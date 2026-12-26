// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package portproxy

import (
	"net"
	"testing"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
)

// Sockets accepted on a published port must have SO_OOBINLINE before data
// arrives. Pipe sets the option only after it has dialed the upstream, and
// until then an urgent byte that is next to be read is dropped if a second
// one follows.
func TestPublishedPortListenerKeepsUrgentDataInline(t *testing.T) {
	p := NewPortProxy(t.Context(), nil, &ProxyConfig{})
	lc := p.listenerConfig
	// Go listens with MPTCP by default where the kernel supports it, and MPTCP
	// listeners don't pass the option on to accepted sockets.
	lc.SetMultipathTCP(false)
	listener, err := lc.Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	var dialer net.Dialer
	client, err := dialer.DialContext(t.Context(), "tcp", listener.Addr().String())
	require.NoError(t, err)
	t.Cleanup(func() { _ = client.Close() })
	server, err := listener.Accept()
	require.NoError(t, err)
	t.Cleanup(func() { _ = server.Close() })

	raw, err := server.(*net.TCPConn).SyscallConn()
	require.NoError(t, err)
	var inline int
	var sockErr error
	require.NoError(t, raw.Control(func(fd uintptr) {
		inline, sockErr = unix.GetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_OOBINLINE)
	}))
	require.NoError(t, sockErr)
	require.Equal(t, 1, inline, "SO_OOBINLINE on the accepted socket")
}
