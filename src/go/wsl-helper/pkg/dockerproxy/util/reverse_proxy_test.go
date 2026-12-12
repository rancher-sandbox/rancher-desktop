/*
Copyright © 2026 SUSE LLC

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
*/

package util

import (
	"bytes"
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

func TestFlushedWriterPeriodicFlush(t *testing.T) {
	t.Parallel()

	flusher := newRecordingFlusher()
	writer := newFlushedWriter(t.Context(), flusher)

	_, err := writer.Write([]byte("data"))
	assert.NoError(t, err)

	select {
	case <-flusher.flushCh:
	case <-time.After(flushInterval * flushTestTimeoutMultiplier):
		t.Fatal("expected periodic flush")
	}
}

func TestFlushedWriterStopFlushingSuppressesPeriodicFlush(t *testing.T) {
	t.Parallel()

	flusher := newRecordingFlusher()
	writer := newFlushedWriter(t.Context(), flusher)

	_, err := writer.Write([]byte("data"))
	assert.NoError(t, err)

	writer.mu.Lock()
	writer.dirty = true
	writer.mu.Unlock()

	writer.stopFlushing()

	assert.False(t, writer.dirty)
	select {
	case <-writer.ctx.Done():
	default:
		t.Fatal("expected flush context to be canceled")
	}
}

const flushTestTimeoutMultiplier = 5

type recordingFlusher struct {
	io.Writer
	flushCh   chan struct{}
	closeOnce sync.Once
}

func newRecordingFlusher() *recordingFlusher {
	return &recordingFlusher{
		Writer:  io.Discard,
		flushCh: make(chan struct{}),
	}
}

func (writer *recordingFlusher) Flush() {
	writer.closeOnce.Do(func() {
		close(writer.flushCh)
	})
}

func TestReverseProxyForwardsContentLength(t *testing.T) {
	type forwarded struct {
		n    int64
		te   []string
		body string
	}
	got := make(chan forwarded, 1)
	front, proxy, _ := newTestRelay(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			got <- forwarded{body: err.Error()}
			return
		}
		got <- forwarded{
			n:    r.ContentLength,
			te:   append([]string(nil), r.TransferEncoding...),
			body: string(body),
		}
		w.WriteHeader(http.StatusNoContent)
	}))

	var director func(*http.Request)
	proxy.Director = func(req *http.Request) {
		if director != nil {
			director(req)
		}
	}

	post := func(t *testing.T, body io.Reader) forwarded {
		t.Helper()
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, front.URL+"/v1.56/containers/start-test/start", body)
		if !assert.NoError(t, err) {
			return forwarded{}
		}
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if !assert.NoError(t, err) {
			return forwarded{}
		}
		defer func() {
			assert.NoError(t, resp.Body.Close())
		}()
		_, err = io.Copy(io.Discard, resp.Body)
		statusOK := assert.NoError(t, err) && assert.Equal(t, http.StatusNoContent, resp.StatusCode)
		select {
		case seen := <-got:
			if !statusOK {
				return forwarded{}
			}
			return seen
		default:
			t.Error("backend did not record the proxied request")
			return forwarded{}
		}
	}

	t.Run("empty object", func(t *testing.T) {
		body := "{}"
		seen := post(t, strings.NewReader(body))
		assert.Equal(t, int64(len(body)), seen.n)
		assert.Empty(t, seen.te)
		assert.Equal(t, body, seen.body)
	})

	t.Run("seven bytes", func(t *testing.T) {
		body := `{"a":1}`
		seen := post(t, strings.NewReader(body))
		assert.Equal(t, int64(len(body)), seen.n)
		assert.Empty(t, seen.te)
		assert.Equal(t, body, seen.body)
	})

	t.Run("no body", func(t *testing.T) {
		seen := post(t, nil)
		assert.Zero(t, seen.n)
		assert.Empty(t, seen.te)
		assert.Empty(t, seen.body)
	})

	t.Run("director", func(t *testing.T) {
		rewritten := `{"rewritten":true}`
		director = func(req *http.Request) {
			req.Body = io.NopCloser(strings.NewReader(rewritten))
			req.ContentLength = int64(len(rewritten))
		}
		t.Cleanup(func() { director = nil })
		seen := post(t, strings.NewReader("{}"))
		assert.Equal(t, int64(len(rewritten)), seen.n)
		assert.Empty(t, seen.te)
		assert.Equal(t, rewritten, seen.body)
	})
}

// lockedBuffer collects the proxy's log output; the proxy writes it from
// server goroutines while the test reads it.
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// newTestRelay starts a server running backend, and a front server that
// relays to it through a ReverseProxy. The proxy logs to the returned buffer.
func newTestRelay(t *testing.T, backend http.Handler) (*httptest.Server, *ReverseProxy, *lockedBuffer) {
	t.Helper()
	backendServer := httptest.NewServer(backend)
	t.Cleanup(backendServer.Close)
	logs := &lockedBuffer{}
	proxy := &ReverseProxy{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", backendServer.Listener.Addr().String())
		},
		ErrorLog: log.New(logs, "", 0),
	}
	front := httptest.NewServer(proxy)
	t.Cleanup(front.Close)
	return front, proxy, logs
}

func TestReverseProxyAbortsTruncatedResponse(t *testing.T) {
	front, _, logs := newTestRelay(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, _, err := http.NewResponseController(w).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		defer conn.Close()
		_, _ = io.WriteString(conn, "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n")
	}))

	req, err := http.NewRequestWithContext(t.Context(), http.MethodGet, front.URL+"/v1.56/images/get", nil)
	if !assert.NoError(t, err) {
		return
	}
	resp, err := http.DefaultClient.Do(req)
	if !assert.NoError(t, err) {
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	assert.ErrorIs(t, err, io.ErrUnexpectedEOF)
	assert.Equal(t, "hello", string(body))
	assert.Contains(t, logs.String(), "failed to stream the response body to the client")
}

func TestReverseProxyRelaysFinalResponseToExpectContinue(t *testing.T) {
	front, _, logs := newTestRelay(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := io.ReadAll(r.Body); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusCreated)
		_, _ = io.WriteString(w, "created")
	}))

	req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, front.URL+"/v1.56/containers/create", strings.NewReader("{}"))
	if !assert.NoError(t, err) {
		return
	}
	req.Header.Set("Expect", "100-continue")
	client := &http.Client{Transport: &http.Transport{ExpectContinueTimeout: time.Second}}
	t.Cleanup(client.CloseIdleConnections)
	resp, err := client.Do(req)
	if !assert.NoError(t, err) {
		return
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	assert.NoError(t, err)
	assert.Equal(t, http.StatusCreated, resp.StatusCode)
	assert.Equal(t, "created", string(body))
	assert.Empty(t, logs.String())
}
