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
	"context"
	"io"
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
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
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
	t.Cleanup(backend.Close)

	var director func(*http.Request)
	proxy := &ReverseProxy{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "tcp", backend.Listener.Addr().String())
		},
		Director: func(req *http.Request) {
			if director != nil {
				director(req)
			}
		},
	}
	front := httptest.NewServer(proxy)
	t.Cleanup(front.Close)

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
