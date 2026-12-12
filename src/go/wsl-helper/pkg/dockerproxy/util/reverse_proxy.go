package util

import (
	"bufio"
	"context"
	"io"
	"log"
	"net"
	"net/http"
	"sync"
	"time"
)

const (
	hostHeaderValue = "api.moby.localhost"
	targetProtocol  = "http://"
	// The amount of time between flushes for a flushWriter
	flushInterval = 100 * time.Millisecond
)

// ReverseProxy relays Docker API requests to dockerd, including the upgraded
// connections that attach, exec and build use. On an upgraded connection it
// passes a half-close from either side through to the other. If the client
// sends data before the proxy hijacks the connection, the proxy forwards
// that data to dockerd too.
//
// httputil.ReverseProxy has relayed upgrades since Go 1.12 and half-closes
// since Go 1.25. But it drops that early data, because it copies only from
// the connection that Hijack returns, and never from the bufio.Reader
// returned with it.
type ReverseProxy struct {
	// Dial provides a custom connection establishment method
	Dial func(network, addr string) (net.Conn, error)

	// DialContext provides a custom dial function with context support.
	// It overrides Dial if both are set.
	DialContext func(ctx context.Context, _, _ string) (net.Conn, error)

	// Director allows modification of the outgoing request before forwarding
	Director func(*http.Request)

	// ModifyResponse enables post-processing of the backend response
	ModifyResponse func(*http.Response) error

	// ErrorLog defines an optional logger for recording errors encountered
	// during request proxying. If not provided, the standard logger from
	// the log package is used instead.
	ErrorLog *log.Logger
}

// ServeHTTP implements the http.Handler interface, routing incoming
// HTTP requests through the custom reverse proxy
//
// When ServeHTTP can't relay the whole response body, as when dockerd
// cuts the response short, it aborts the response by panicking with
// http.ErrAbortHandler. So it must run under net/http's server, which
// recovers that panic.
func (proxy ReverseProxy) ServeHTTP(rw http.ResponseWriter, r *http.Request) {
	proxy.forwardRequest(rw, r)
}

// forwardRequest is the core method that handles request proxying,
// with special handling for Docker API-specific requirements.
//
// Primary responsibilities:
// - Establish backend connection
// - Forward request to backend
// - Handle response streaming
// - Support protocol upgrades
// - Ensure proper connection management
func (proxy *ReverseProxy) forwardRequest(w http.ResponseWriter, r *http.Request) {
	// Early check to ensure the ResponseWriter supports http.Flusher.
	// This allows immediate error feedback to the client if the required
	// functionality is not available, rather than failing later during streaming.
	flusher, ok := w.(http.Flusher)
	if !ok {
		proxy.sendError(w, "expected http.ResponseWriter to be an http.Flusher", http.StatusInternalServerError)
		return
	}

	// Leverage the original request's context as the base
	ctx := r.Context()

	// Create a new context with cancellation to ensure we can stop the flush
	// The context will be canceled when the request is done or if needed earlier
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	var backendConn net.Conn
	var err error
	if proxy.DialContext != nil {
		// Establish a connection to the backend using a custom DialContext if provided
		backendConn, err = proxy.DialContext(ctx, "", "")
	} else {
		// Fallback to the custom Dial method if DialContext is not set
		backendConn, err = proxy.Dial("", "")
	}
	if err != nil {
		proxy.sendError(w, "failed to connect to the backend: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer backendConn.Close()

	// Create a new HTTP request with the same headers
	url := targetProtocol + hostHeaderValue + r.RequestURI
	newReq, err := http.NewRequestWithContext(ctx, r.Method, url, r.Body)
	if err != nil {
		proxy.sendError(w, "failed to create a request for the backend: "+err.Error(), http.StatusInternalServerError)
		return
	}
	newReq.Header = r.Header
	// NewRequestWithContext only sets ContentLength for in-memory readers.
	// A server body stays at 0, so Write sends Transfer-Encoding: chunked
	// and dockerd sees ContentLength -1. Copy the inbound length first;
	// Director may replace the body and set its own length afterwards.
	newReq.ContentLength = r.ContentLength

	// Director function
	// Allows complete customization of the outgoing request
	if proxy.Director != nil {
		proxy.Director(newReq)
	}
	// Prevent automatic connection closure
	newReq.Close = false

	// Forward the modified request to the backend
	if err = newReq.Write(backendConn); err != nil {
		proxy.sendError(w, "failed to forward the request to the backend: "+err.Error(), http.StatusBadGateway)
		return
	}

	// Read the response from the backend. Skip interim 1xx responses other
	// than 101, such as the 100 Continue that dockerd sends when the
	// request has `Expect: 100-continue`. The client doesn't need dockerd's,
	// because net/http's server sent it a 100 Continue when the relay first
	// read the request body, in Director or in Write.
	bufferedReader := bufio.NewReader(backendConn)
	var backendResponse *http.Response
	for {
		backendResponse, err = http.ReadResponse(bufferedReader, newReq)
		if err != nil || backendResponse.StatusCode >= http.StatusOK ||
			backendResponse.StatusCode == http.StatusSwitchingProtocols {
			break
		}
	}
	if err != nil {
		proxy.sendError(w, "failed to read the response from the backend: "+err.Error(), http.StatusBadGateway)
		return
	}
	defer backendResponse.Body.Close()
	// ModifyResponse function
	// Allows post-processing of the backend response
	if proxy.ModifyResponse != nil {
		err := proxy.ModifyResponse(backendResponse)
		if err != nil {
			proxy.sendError(w, "failed to modify the response from the backend: "+err.Error(), http.StatusInternalServerError)
			return
		}
	}

	// Propagate backend response headers to the client
	for key, values := range backendResponse.Header {
		for _, value := range values {
			w.Header().Add(key, value)
		}
	}

	// Write the response status code and headers and flush it immediately
	w.WriteHeader(backendResponse.StatusCode)
	flusher.Flush()

	// Check if the response has a status code of 101 (Switching Protocols)
	if backendResponse.StatusCode == http.StatusSwitchingProtocols {
		// When reading the response, the buffered reader may have consumed part of the body
		// beyond the headers. We need to recover these overread bytes and ensure they are
		// sent to the client immediately after hijacking the connection.
		bufferedBytesLen := bufferedReader.Buffered()
		pendingResponseBytes, err := bufferedReader.Peek(bufferedBytesLen)
		if err != nil {
			proxy.logf("failed to peek for buffered bytes: %v", err)
			return
		}
		proxy.handleUpgradedConnection(w, backendConn, pendingResponseBytes)
		return
	}

	// Close the connection to dockerd once the client goes away. Otherwise
	// the relay keeps reading a stream such as `docker logs -f` until dockerd
	// ends it. net/http also cancels ctx when a client only half-closes,
	// because it can't tell that from the client leaving. So a client that
	// half-closes loses the rest of the response. Upgraded connections are
	// exempt, because an attach or exec client may half-close before the
	// proxy hijacks its connection, and it still needs the output.
	stop := context.AfterFunc(ctx, func() { backendConn.Close() })
	defer stop()

	// Stream the response body back to the client
	// flushedWriter is a critical component for supporting
	// long-running, streaming connections like "docker log -f"
	fw := newFlushedWriter(ctx, w)
	_, err = io.Copy(fw, backendResponse.Body)
	fw.stopFlushing()
	if err != nil {
		// Abort the response, so that the client gets an error and not a
		// truncated body that looks complete. Flush first, because net/http
		// drops whatever is still buffered when a handler aborts, and the
		// client should get the bytes copied before the error. Once the client
		// has gone, ctx is done and the copy error is expected, so the relay
		// doesn't log it.
		flusher.Flush()
		if ctx.Err() == nil {
			proxy.logf("failed to stream the response body to the client: %v", err)
		}
		panic(http.ErrAbortHandler)
	}
}

// handleUpgradedConnection manages HTTP protocol upgrades (e.g., WebSocket),
// specifically tailored for Docker API's hijacking mechanism.
//
// This method:
// - Hijacks the existing connection
// - Handling any buffered data that was overread during the initial response parsing
// - Enables bidirectional communication after protocol upgrade
func (proxy *ReverseProxy) handleUpgradedConnection(w http.ResponseWriter, backendConn net.Conn, pendingResponseBytes []byte) {
	// Cast writer to safely hijack the connection
	hijacker, ok := w.(http.Hijacker)
	if !ok {
		proxy.logf("client response writer does not support http.Hijacker")
		return
	}

	// Hijack attempts to take control of the underlying connection
	// Returns:
	// - clientConn: The raw network connection
	// - bufferedClientConn: A buffered reader/writer for any pending data
	clientConn, bufferedClientConn, err := hijacker.Hijack()
	if err != nil {
		proxy.logf("cannot hijack client connection: %v", err)
		return
	}
	defer clientConn.Close()

	// Flush any buffered data in the writer to ensure no data is lost
	if bufferedClientConn.Writer.Buffered() > 0 {
		if err := bufferedClientConn.Flush(); err != nil {
			proxy.logf("failed to flush client connection: %v", err)
			return
		}
	}

	// Process any data already buffered in the reader before full duplex communication
	// This prevents losing any data that might have been read but not yet processed
	if bufferedLen := bufferedClientConn.Reader.Buffered(); bufferedLen > 0 {
		bufferedData := make([]byte, bufferedLen)
		_, err := bufferedClientConn.Read(bufferedData)
		if err != nil {
			proxy.logf("failed to read buffered data from the client: %v", err)
			return
		}
		_, err = backendConn.Write(bufferedData)
		if err != nil {
			proxy.logf("failed to write buffered data to the backend: %v", err)
			return
		}
	}

	// After hijacking the connection, send any pending bytes that were overread by the buffered reader
	// during the initial response parsing. This ensures no data is lost during the protocol upgrade.
	_, err = clientConn.Write(pendingResponseBytes)
	if err != nil {
		proxy.logf("failed to write pending response data the client: %v", err)
		return
	}

	// Cast backend and client connections to HalfReadWriteCloser
	var halfCloserBackendConn HalfReadWriteCloser
	var halfCloserClientConn HalfReadWriteCloser
	if halfCloser, ok := backendConn.(HalfReadWriteCloser); !ok {
		proxy.logf("backend connection does not implement HalfReadCloseWriter")
		return
	} else {
		halfCloserBackendConn = halfCloser
	}
	if halfCloser, ok := clientConn.(HalfReadWriteCloser); !ok {
		proxy.logf("client connection does not implement HalfReadCloseWriter")
		return
	} else {
		halfCloserClientConn = halfCloser
	}

	// Establish a bidirectional pipe between client and backend connections
	// This allows full-duplex communication with support for half-closes
	// Critical for Docker API's stream-based communication model
	if err := Pipe(halfCloserClientConn, halfCloserBackendConn); err != nil {
		proxy.logf("piping client to backend failed: %v", err)
	}
}

func (proxy *ReverseProxy) sendError(w http.ResponseWriter, msg string, statusCode int) {
	proxy.logf("%s", msg)
	http.Error(w, msg, statusCode)
}

func (proxy *ReverseProxy) logf(format string, args ...any) {
	logger := proxy.ErrorLog
	if logger == nil {
		logger = log.Default()
	}
	logger.Printf(format, args...)
}

// flushedWriter wraps an io.Writer with periodic flushing capability.
// It ensures that data is periodically flushed to the underlying writer.
type flushedWriter struct {
	w      io.Writer          // Underlying writer to which data is written.
	mu     sync.Mutex         // Mutex to protect concurrent access to the writer and dirty flag.
	ctx    context.Context    // Context to control the lifecycle of the periodic flusher.
	cancel context.CancelFunc // Cancels the periodic flusher context.
	dirty  bool               // Flag indicating whether the writer may have unflushed data.
}

// NewFlushedWriter creates and initializes a new flushedWriter instance.
// The provided writer w must implement both io.Writer and http.Flusher interfaces.
// If w does not implement http.Flusher, the writer will work but no periodic
// flushing will be performed. It is the caller's responsibility to ensure
// that w implements http.Flusher before instantiation if periodic flushing
// is required.
func newFlushedWriter(ctx context.Context, w io.Writer) *flushedWriter {
	flushCtx, flushCancel := context.WithCancel(ctx)
	fw := &flushedWriter{
		w:      w,
		ctx:    flushCtx,
		cancel: flushCancel,
	}

	// periodicFlusher runs a loop that periodically flushes the writer
	periodicFlusher := func(flusher http.Flusher) {
		ticker := time.NewTicker(flushInterval)
		defer ticker.Stop()

		for {
			select {
			case <-fw.ctx.Done():
				return
			case <-ticker.C:
				fw.mu.Lock()
				if fw.dirty {
					flusher.Flush()
					fw.dirty = false
				}
				fw.mu.Unlock()
			}
		}
	}

	// Type assert the writer to http.Flusher
	if flusher, ok := w.(http.Flusher); ok {
		// Start periodic flushing in a goroutine
		go periodicFlusher(flusher)
	}

	return fw
}

// Write implements io.Writer and protects the underlying writer with a mutex
func (fw *flushedWriter) Write(p []byte) (n int, err error) {
	fw.mu.Lock()
	defer fw.mu.Unlock()

	n, err = fw.w.Write(p)
	if n > 0 {
		fw.dirty = true
	}
	return n, err
}

// stopFlushing stops the periodic flusher and clears any pending flush state.
// It should be called after streaming completes to avoid concurrent flushes on close.
func (fw *flushedWriter) stopFlushing() {
	fw.mu.Lock()
	fw.dirty = false
	fw.cancel()
	fw.mu.Unlock()
}
