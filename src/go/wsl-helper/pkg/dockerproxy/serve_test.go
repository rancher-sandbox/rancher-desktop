// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

//go:build linux || windows

package dockerproxy

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/sirupsen/logrus"
	logrustest "github.com/sirupsen/logrus/hooks/test"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// isolateMungers gives the test an empty munger registry and restores the
// previous one afterwards.
func isolateMungers(t *testing.T) {
	saved := mungerMapping.mungers
	mungerMapping.mungers = make(map[string]*mungerMethodMapping)
	t.Cleanup(func() { mungerMapping.mungers = saved })
}

func TestMungeResponseReusesContainerID(t *testing.T) {
	isolateMungers(t)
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

func TestMungeResponseUsesIDResolvedBeforeDelete(t *testing.T) {
	isolateMungers(t)
	const apiPath = "/test-delete/{id}"
	const longID = "0123456789abcdef"

	var deleted atomic.Bool
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		if deleted.Load() {
			w.WriteHeader(http.StatusNotFound)
			_, _ = io.WriteString(w, `{"message":"No such container: name"}`)
			return
		}
		_, _ = io.WriteString(w, `{"Id":"`+longID+`"}`)
	}))
	defer backend.Close()
	dialer := func(ctx context.Context) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "tcp", backend.Listener.Addr().String())
	}

	var responseID string
	RegisterResponseMunger(http.MethodDelete, apiPath, func(_ *http.Response, _ *RequestContextValue, templates map[string]string) error {
		responseID = templates["id"]
		return nil
	})

	ctx := context.WithValue(context.Background(), requestContext, &RequestContextValue{})
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete,
		"http://proxy.invalid/v1.41.0/test-delete/name", http.NoBody)
	require.NoError(t, err)

	munger := newRequestMunger()
	require.NoError(t, munger.MungeRequest(req, dialer))
	deleted.Store(true)
	resp := &http.Response{Request: req, Body: io.NopCloser(strings.NewReader(""))}
	require.NoError(t, munger.MungeResponse(resp, dialer))

	assert.Equal(t, longID, responseID)
}

func TestMungeKeepsIDWhenInspectFails(t *testing.T) {
	t.Run("missing container", func(t *testing.T) {
		testMungeKeepsID(t, http.StatusNotFound, nil)
	})
	t.Run("server error", func(t *testing.T) {
		testMungeKeepsID(t, http.StatusInternalServerError, []string{"unable to resolve container id"})
	})
}

func testMungeKeepsID(t *testing.T, status int, expectedLogs []string) {
	isolateMungers(t)
	const apiPath = "/test-missing/{id}"

	var inspectCount atomic.Int32
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		inspectCount.Add(1)
		w.WriteHeader(status)
		_, _ = io.WriteString(w, `{"message":"inspect failed"}`)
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

	output := logrus.StandardLogger().Out
	hooks := logrus.StandardLogger().ReplaceHooks(make(logrus.LevelHooks))
	t.Cleanup(func() {
		logrus.SetOutput(output)
		logrus.StandardLogger().ReplaceHooks(hooks)
	})
	logrus.SetOutput(io.Discard)
	logs := logrustest.NewGlobal()

	ctx := context.WithValue(context.Background(), requestContext, &RequestContextValue{})
	req, err := http.NewRequestWithContext(ctx, http.MethodGet,
		"http://proxy.invalid/v1.41.0/test-missing/name", http.NoBody)
	require.NoError(t, err)

	munger := newRequestMunger()
	require.NoError(t, munger.MungeRequest(req, dialer))
	resp := &http.Response{Request: req, Body: io.NopCloser(strings.NewReader(""))}
	require.NoError(t, munger.MungeResponse(resp, dialer))

	assert.Equal(t, "name", requestID)
	assert.Equal(t, "name", responseID)
	assert.Equal(t, int32(1), inspectCount.Load())
	var messages []string
	for _, entry := range logs.AllEntries() {
		messages = append(messages, entry.Message)
	}
	assert.Equal(t, expectedLogs, messages)
}
