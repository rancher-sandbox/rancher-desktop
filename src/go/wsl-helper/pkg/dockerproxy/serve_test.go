//go:build linux || windows

package dockerproxy

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sirupsen/logrus"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestMungeResponseReusesContainerID(t *testing.T) {
	const apiPath = "/test-archive/{id}"
	const longID = "0123456789abcdef"

	var inspectCount atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		inspectCount.Add(1)
		_, _ = io.WriteString(w, `{"Id":"`+longID+`"}`)
	}))
	defer backend.Close()
	dialer := func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", backend.Listener.Addr().String())
	}

	var requestID, responseID string
	RegisterRequestMunger(http.MethodGet, apiPath, func(_ *http.Request, _ *RequestContextValue, templates map[string]string) error {
		requestID = templates["id"]
		return nil
	})
	RegisterResponseMunger(http.MethodGet, apiPath, func(_ *http.Response, _ *RequestContextValue, templates map[string]string) error {
		responseID = templates["id"]
		return nil
	})

	ctx := context.WithValue(context.Background(), requestContext, &RequestContextValue{})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		"http://proxy.invalid/v1.41.0/test-archive/name", http.NoBody)
	require.NoError(t, err)

	munger := newRequestMunger()
	require.NoError(t, munger.MungeRequest(req, dialer))
	resp := &http.Response{Request: req, Body: io.NopCloser(strings.NewReader(""))}
	require.NoError(t, munger.MungeResponse(resp, dialer))

	assert.Equal(t, longID, requestID)
	assert.Equal(t, longID, responseID)
	// dockerd keeps the container locked until the response body is read, so
	// inspecting it again while handling the response would deadlock.
	assert.Equal(t, int32(1), inspectCount.Load())
}

func TestProxyDoesNotLogCredentials(t *testing.T) {
	const apiPath = "/test-credentials"

	backend := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer backend.Close()
	RegisterRequestMunger(http.MethodPost, apiPath, func(*http.Request, *RequestContextValue, map[string]string) error {
		return errors.New("munger error")
	})

	var logs bytes.Buffer
	oldOutput, oldLevel := logrus.StandardLogger().Out, logrus.GetLevel()
	logrus.SetOutput(&logs)
	logrus.SetLevel(logrus.TraceLevel)
	defer func() {
		logrus.SetOutput(oldOutput)
		logrus.SetLevel(oldLevel)
	}()

	proxy := httptest.NewServer(newProxy(func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", backend.Listener.Addr().String())
	}, log.Default()))
	defer proxy.Close()
	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost,
		proxy.URL+apiPath+"?buildargs=query-secret", http.NoBody)
	require.NoError(t, err)
	req.Header.Set("X-Registry-Auth", "header-secret")
	resp, err := http.DefaultClient.Do(req)
	require.NoError(t, err)
	require.NoError(t, resp.Body.Close())
	proxy.Close()

	for _, message := range []string{"got proxy request", "could not munge request", "got backend response"} {
		assert.Contains(t, logs.String(), message)
	}
	assert.NotContains(t, logs.String(), "query-secret")
	assert.NotContains(t, logs.String(), "header-secret")
}
