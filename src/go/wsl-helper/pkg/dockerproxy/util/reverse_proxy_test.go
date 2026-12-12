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
	"bufio"
	"bytes"
	"context"
	"errors"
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

func TestReverseProxyClosesStreamWhenClientLeaves(t *testing.T) {
	backendDone := make(chan error, 1)
	front, _, logs := newTestRelay(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		select {
		case <-r.Context().Done():
			backendDone <- nil
		case <-time.After(5 * time.Second):
			backendDone <- errors.New("backend request context still live")
		}
	}))

	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, front.URL+"/v1.56/events", nil)
	if !assert.NoError(t, err) {
		return
	}
	resp, err := http.DefaultClient.Do(req)
	if !assert.NoError(t, err) {
		return
	}
	defer resp.Body.Close()
	assert.Equal(t, http.StatusOK, resp.StatusCode)
	cancel()

	select {
	case err := <-backendDone:
		assert.NoError(t, err)
	case <-time.After(10 * time.Second):
		t.Fatal("backend handler did not return")
	}
	// Wait for the relay's handler to return before checking its log.
	front.Close()
	assert.Empty(t, logs.String())
}

// TestReverseProxyUpgrade covers the relay's 101 Switching Protocols path.
func TestReverseProxyUpgrade(t *testing.T) {
	const upgradeRequest = "POST /v1.56/containers/x/attach?stdin=1&stream=1 HTTP/1.1\r\n" +
		"Host: api.moby.localhost\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n"

	// relay starts a backend that hijacks, sends a 101 and hands the
	// upgraded stream to serve. A raw client sends the upgrade request
	// followed by early, reads the relayed 101 headers and calls
	// afterUpgrade. relay returns what the client reads after that.
	// With halfCloseFirst, the client half-closes right after sending the
	// request, and the backend sends the 101 only once net/http has
	// cancelled the request context. The proxy dials without that context,
	// so that the cancellation can't fail the dial.
	relay := func(t *testing.T, early string, halfCloseFirst bool, serve func(conn net.Conn, r io.Reader), afterUpgrade func(conn *net.TCPConn)) string {
		t.Helper()
		cancelled := make(chan struct{})
		front, proxy, logs := newTestRelay(t, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if halfCloseFirst {
				select {
				case <-cancelled:
				case <-time.After(2 * time.Second):
					t.Error("net/http never cancelled the request context")
					return
				}
			}
			conn, brw, err := http.NewResponseController(w).Hijack()
			if err != nil {
				t.Error(err)
				return
			}
			defer conn.Close()
			assert.NoError(t, conn.SetDeadline(time.Now().Add(2*time.Second)))
			_, _ = io.WriteString(conn, "HTTP/1.1 101 UPGRADED\r\nConnection: Upgrade\r\nUpgrade: tcp\r\n\r\n")
			serve(conn, brw)
		}))
		if halfCloseFirst {
			dial := proxy.DialContext
			proxy.DialContext = func(ctx context.Context, network, addr string) (net.Conn, error) {
				context.AfterFunc(ctx, func() { close(cancelled) })
				return dial(context.WithoutCancel(ctx), network, addr)
			}
		}
		conn, err := (&net.Dialer{}).DialContext(t.Context(), "tcp", front.Listener.Addr().String())
		if !assert.NoError(t, err) {
			return ""
		}
		defer conn.Close()
		assert.NoError(t, conn.SetDeadline(time.Now().Add(2*time.Second)))
		_, err = io.WriteString(conn, upgradeRequest+early)
		assert.NoError(t, err)
		if halfCloseFirst {
			assert.NoError(t, conn.(*net.TCPConn).CloseWrite())
		}
		reader := bufio.NewReader(conn)
		status, err := reader.ReadString('\n')
		assert.NoError(t, err)
		assert.True(t, strings.HasPrefix(status, "HTTP/1.1 101 "), "status: %q", status)
		for line := status; err == nil && line != "\r\n"; {
			line, err = reader.ReadString('\n')
		}
		assert.NoError(t, err)
		afterUpgrade(conn.(*net.TCPConn))
		out, err := io.ReadAll(reader)
		assert.NoError(t, err)
		assert.Empty(t, logs.String())
		return string(out)
	}

	t.Run("half-close after 101", func(t *testing.T) {
		out := relay(t, "", false, func(conn net.Conn, r io.Reader) {
			_, err := io.ReadAll(r)
			assert.NoError(t, err)
			_, _ = io.WriteString(conn, "output")
		}, func(conn *net.TCPConn) {
			assert.NoError(t, conn.CloseWrite())
		})
		assert.Equal(t, "output", out)
	})

	t.Run("data before 101", func(t *testing.T) {
		out := relay(t, "early", false, func(conn net.Conn, r io.Reader) {
			got := make([]byte, len("early"))
			_, err := io.ReadFull(r, got)
			assert.NoError(t, err)
			_, _ = io.WriteString(conn, "got:"+string(got))
		}, func(*net.TCPConn) {})
		assert.Equal(t, "got:early", out)
	})

	t.Run("half-close before 101", func(t *testing.T) {
		out := relay(t, "", true, func(conn net.Conn, r io.Reader) {
			_, err := io.ReadAll(r)
			assert.NoError(t, err)
			_, _ = io.WriteString(conn, "output")
		}, func(*net.TCPConn) {})
		assert.Equal(t, "output", out)
	})
}
