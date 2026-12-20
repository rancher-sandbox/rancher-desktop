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
package utils

import (
	"bytes"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"testing"
	"time"

	"github.com/stretchr/testify/require"
	"golang.org/x/sys/unix"
)

const testTimeout = 5 * time.Second

func listen(t *testing.T) net.Listener {
	t.Helper()
	l, err := (&net.ListenConfig{}).Listen(t.Context(), "tcp", "127.0.0.1:0")
	require.NoError(t, err)
	return l
}

func dial(t *testing.T, addr net.Addr) net.Conn {
	t.Helper()
	c, err := (&net.Dialer{}).DialContext(t.Context(), addr.Network(), addr.String())
	require.NoError(t, err)
	return c
}

// startPipe returns both ends of a connection that goes through Pipe.
func startPipe(t *testing.T) (client, server *net.TCPConn) {
	t.Helper()
	upstream := listen(t)
	defer upstream.Close()
	proxy := listen(t)
	defer proxy.Close()

	c := dial(t, proxy.Addr())
	proxied, err := proxy.Accept()
	require.NoError(t, err)
	go func() {
		defer proxied.Close()
		Pipe(t.Context(), proxied, upstream.Addr().String())
	}()
	s, err := upstream.Accept()
	require.NoError(t, err)

	for _, conn := range []net.Conn{c, s} {
		require.NoError(t, conn.SetDeadline(time.Now().Add(testTimeout)))
		t.Cleanup(func() { conn.Close() })
	}
	return c.(*net.TCPConn), s.(*net.TCPConn)
}

func writeUrgent(conn *net.TCPConn, b byte) error {
	raw, err := conn.SyscallConn()
	if err != nil {
		return err
	}
	return sendUrgent(raw, []byte{b})
}

// receiveUrgent waits for an urgent byte on a socket without SO_OOBINLINE.
func receiveUrgent(t *testing.T, conn *net.TCPConn) byte {
	t.Helper()
	raw, err := conn.SyscallConn()
	require.NoError(t, err)
	b := make([]byte, 1)
	require.Eventually(t, func() bool {
		var n int
		var sockErr error
		err := raw.Control(func(fd uintptr) {
			n, _, sockErr = unix.Recvfrom(int(fd), b, unix.MSG_OOB|unix.MSG_DONTWAIT)
		})
		return err == nil && sockErr == nil && n == 1
	}, testTimeout, time.Millisecond, "no urgent data received")
	return b[0]
}

func readString(t *testing.T, conn net.Conn, n int) string {
	t.Helper()
	b := make([]byte, n)
	_, err := io.ReadFull(conn, b)
	require.NoError(t, err)
	return string(b)
}

func TestPipeForwardsUrgentData(t *testing.T) {
	for _, direction := range []string{"client to server", "server to client"} {
		for _, before := range []string{"abc", ""} {
			t.Run(direction+" after "+`"`+before+`"`, func(t *testing.T) {
				from, to := startPipe(t)
				if direction == "server to client" {
					from, to = to, from
				}
				_, err := from.Write([]byte(before))
				require.NoError(t, err)
				require.NoError(t, writeUrgent(from, 'X'))
				_, err = from.Write([]byte("def"))
				require.NoError(t, err)

				require.Equal(t, before, readString(t, to, len(before)))
				require.Equal(t, byte('X'), receiveUrgent(t, to))
				require.Equal(t, "def", readString(t, to, 3))
			})
		}
	}
}

// The socket buffers fill up here, so the receiver learns about the urgent byte
// before the byte itself arrives.
func TestPipeKeepsUrgentPositionInLargeStream(t *testing.T) {
	client, server := startPipe(t)
	before, after := make([]byte, 16<<20+7), make([]byte, 4<<20+3)
	_, _ = rand.Read(before)
	_, _ = rand.Read(after)

	sent := make(chan error, 1)
	go func() {
		sent <- func() error {
			if _, err := client.Write(before); err != nil {
				return err
			}
			if err := writeUrgent(client, 'X'); err != nil {
				return err
			}
			if _, err := client.Write(after); err != nil {
				return err
			}
			return client.CloseWrite()
		}()
	}()

	raw, err := server.SyscallConn()
	require.NoError(t, err)
	require.NoError(t, setOOBInline(raw))
	var received bytes.Buffer
	var marks []int
	buf := make([]byte, 10000)
	for {
		n, where, err := receive(raw, nil, buf)
		if err == io.EOF {
			break
		}
		require.NoError(t, err)
		if where == urgentInBuffer {
			marks = append(marks, received.Len())
		}
		received.Write(buf[:n])
	}
	require.NoError(t, <-sent)
	require.Equal(t, []int{len(before)}, marks)
	require.True(t, bytes.Equal(received.Bytes(), append(append(before, 'X'), after...)), "stream differs")
}

// tcpPair returns both ends of a direct connection.
func tcpPair(t *testing.T) (a, b *net.TCPConn) {
	t.Helper()
	l := listen(t)
	defer l.Close()
	c := dial(t, l.Addr())
	s, err := l.Accept()
	require.NoError(t, err)
	for _, conn := range []net.Conn{c, s} {
		require.NoError(t, conn.SetDeadline(time.Now().Add(testTimeout)))
		t.Cleanup(func() { conn.Close() })
	}
	return c.(*net.TCPConn), s.(*net.TCPConn)
}

// Everything has arrived and the sender has closed before copying starts. In
// front of the urgent byte, splice then returns 0 as it does at EOF.
func TestCopyTCPUrgentDataBeforeClose(t *testing.T) {
	for _, useSplice := range []bool{true, false} {
		for _, after := range []string{"def", ""} {
			t.Run(fmt.Sprintf("splice=%v after=%q", useSplice, after), func(t *testing.T) {
				sender, src := tcpPair(t)
				dst, receiver := tcpPair(t)
				_, err := sender.Write([]byte("abc"))
				require.NoError(t, err)
				require.NoError(t, writeUrgent(sender, 'X'))
				_, err = sender.Write([]byte(after))
				require.NoError(t, err)
				require.NoError(t, sender.CloseWrite())
				time.Sleep(20 * time.Millisecond)

				var pipe *splicePipe
				if useSplice {
					pipe, err = newSplicePipe()
					require.NoError(t, err)
					defer pipe.close()
				}
				require.NoError(t, copyTCP(dst, src, pipe))
				require.NoError(t, dst.CloseWrite())

				require.Equal(t, "abc", readString(t, receiver, 3))
				require.Equal(t, byte('X'), receiveUrgent(t, receiver))
				rest, err := io.ReadAll(receiver)
				require.NoError(t, err)
				require.Equal(t, after, string(rest))
			})
		}
	}
}
