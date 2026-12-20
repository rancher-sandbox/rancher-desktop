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
	"errors"
	"io"
	"net"
	"syscall"

	"golang.org/x/sys/unix"
)

const (
	// maxSplice is the most data to move at once, and the pipe size to ask for.
	maxSplice = 1 << 20
	// readBufferSize is used if there is no pipe to splice through.
	readBufferSize = 64 * 1024
	// fallbackBufferSize is used for the few reads needed next to splice.
	fallbackBufferSize = 4 * 1024
)

// copyStream copies src to dst until EOF. Between TCP connections it also
// forwards urgent data (MSG_OOB) as urgent data.
//
// io.Copy must not be used between TCP connections here: it uses splice(2) and
// waits for more data if that returns EAGAIN. But splice also returns EAGAIN in
// front of an urgent byte, however much data is queued, so the connection stalls.
func copyStream(dst, src net.Conn) error {
	tcpDst, dstOK := dst.(*net.TCPConn)
	tcpSrc, srcOK := src.(*net.TCPConn)
	if !dstOK || !srcOK {
		_, err := io.Copy(dst, src)
		return err
	}
	pipe, err := newSplicePipe()
	if err != nil {
		// For example too many open files. Copying works without the pipe too.
		return copyTCP(tcpDst, tcpSrc, nil)
	}
	defer pipe.close()
	return copyTCP(tcpDst, tcpSrc, pipe)
}

// copyTCP copies src to dst until EOF, with splice if pipe is not nil.
func copyTCP(dst, src *net.TCPConn, pipe *splicePipe) error {
	rawDst, err := dst.SyscallConn()
	if err != nil {
		return err
	}
	rawSrc, err := src.SyscallConn()
	if err != nil {
		return err
	}
	if err := setOOBInline(rawSrc); err != nil {
		return err
	}

	size := readBufferSize
	if pipe != nil {
		size = fallbackBufferSize
	}
	buf := make([]byte, size)
	for {
		n, where, err := receive(rawSrc, pipe, buf)
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
		switch where {
		case inPipe:
			err = pipe.drainTo(rawDst, n)
		case inBuffer:
			_, err = dst.Write(buf[:n])
		case urgentInBuffer:
			err = sendUrgent(rawDst, buf[:n])
		}
		if err != nil {
			return err
		}
	}
}

// location tells where receive has put the data.
type location int

const (
	inPipe location = iota
	inBuffer
	urgentInBuffer
)

// receive waits for data on a socket that has SO_OOBINLINE set. It returns
// either ordinary data, or a single urgent byte.
func receive(conn syscall.RawConn, pipe *splicePipe, buf []byte) (n int, where location, err error) {
	var sockErr error
	err = conn.Read(func(fd uintptr) bool {
		if pipe != nil {
			n, sockErr = pipe.fillFrom(int(fd))
			if n > 0 {
				where = inPipe
				return true
			}
			if sockErr != nil && !errors.Is(sockErr, unix.EAGAIN) {
				return true
			}
			// EAGAIN means no data or an urgent byte, and 0 means EOF or an
			// urgent byte after the peer has closed. Only a read can tell.
		}
		var urgent bool
		n, urgent, sockErr = readToMark(int(fd), buf)
		where = inBuffer
		if urgent {
			where = urgentInBuffer
		}
		return !errors.Is(sockErr, unix.EAGAIN)
	})
	switch {
	case err != nil:
		return 0, where, err
	case sockErr != nil:
		return 0, where, sockErr
	case n == 0:
		return 0, where, io.EOF
	}
	return n, where, nil
}

// readToMark reads without blocking, either ordinary data in front of the
// urgent mark, or the single urgent byte at the mark.
func readToMark(fd int, buf []byte) (n int, urgent bool, err error) {
	// Look for the mark only once there is data to read. Otherwise an urgent
	// byte could arrive between the check and the read, and go unnoticed.
	n, err = retryEINTR(func() (int, error) {
		n, _, err := unix.Recvfrom(fd, buf[:1], unix.MSG_PEEK|unix.MSG_DONTWAIT)
		return n, err
	})
	if err != nil || n == 0 {
		return 0, false, err
	}
	mark, err := unix.IoctlGetInt(fd, unix.SIOCATMARK)
	if err != nil {
		return 0, false, err
	}
	if mark != 0 {
		buf = buf[:1]
	}
	// If the mark is further ahead, the kernel ends this read in front of it.
	n, err = retryEINTR(func() (int, error) { return unix.Read(fd, buf) })
	return n, mark != 0, err
}

// setOOBInline keeps urgent bytes at their place in the stream. It applies to
// bytes that have already arrived too, as long as they have not been read.
func setOOBInline(conn syscall.RawConn) error {
	var sockErr error
	err := conn.Control(func(fd uintptr) {
		sockErr = unix.SetsockoptInt(int(fd), unix.SOL_SOCKET, unix.SO_OOBINLINE, 1)
	})
	return errors.Join(err, sockErr)
}

// sendUrgent sends a single byte as urgent data.
func sendUrgent(conn syscall.RawConn, b []byte) error {
	var sockErr error
	err := conn.Write(func(fd uintptr) bool {
		_, sockErr = retryEINTR(func() (int, error) {
			return unix.SendmsgN(int(fd), b, nil, nil, unix.MSG_OOB|unix.MSG_NOSIGNAL|unix.MSG_DONTWAIT)
		})
		return !errors.Is(sockErr, unix.EAGAIN)
	})
	return errors.Join(err, sockErr)
}

// splicePipe is the pipe that splice(2) needs between two sockets.
type splicePipe struct{ r, w int }

func newSplicePipe() (*splicePipe, error) {
	var fds [2]int
	if err := unix.Pipe2(fds[:], unix.O_CLOEXEC|unix.O_NONBLOCK); err != nil {
		return nil, err
	}
	// A larger pipe is faster, but the default size works too.
	_, _ = unix.FcntlInt(uintptr(fds[1]), unix.F_SETPIPE_SZ, maxSplice)
	return &splicePipe{r: fds[0], w: fds[1]}, nil
}

func (p *splicePipe) close() {
	_ = unix.Close(p.r)
	_ = unix.Close(p.w)
}

// fillFrom moves data from a socket into the pipe, which must be empty.
func (p *splicePipe) fillFrom(fd int) (int, error) {
	return retryEINTR(func() (int, error) {
		n, err := unix.Splice(fd, nil, p.w, nil, maxSplice, unix.SPLICE_F_NONBLOCK)
		return max(int(n), 0), err
	})
}

// drainTo moves the n bytes in the pipe to a connection.
func (p *splicePipe) drainTo(conn syscall.RawConn, n int) error {
	var sockErr error
	err := conn.Write(func(fd uintptr) bool {
		for n > 0 {
			var moved int
			moved, sockErr = retryEINTR(func() (int, error) {
				n, err := unix.Splice(p.r, nil, int(fd), nil, n, unix.SPLICE_F_NONBLOCK)
				return int(n), err
			})
			if errors.Is(sockErr, unix.EAGAIN) {
				return false // the socket is full, as the pipe is not empty
			}
			if sockErr == nil && moved == 0 {
				sockErr = io.ErrUnexpectedEOF
			}
			if sockErr != nil {
				return true
			}
			n -= moved
		}
		return true
	})
	return errors.Join(err, sockErr)
}

func retryEINTR(f func() (int, error)) (int, error) {
	for {
		n, err := f()
		if !errors.Is(err, unix.EINTR) {
			return n, err
		}
	}
}
