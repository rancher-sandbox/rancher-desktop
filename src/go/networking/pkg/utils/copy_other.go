//go:build !linux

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
	"io"
	"net"
	"syscall"
)

// KeepUrgentDataInline is a Control function for net.ListenConfig and
// net.Dialer. Only Linux needs it.
func KeepUrgentDataInline(_, _ string, _ syscall.RawConn) error {
	return nil
}

// copyStream copies src to dst until EOF.
func copyStream(dst, src net.Conn) error {
	_, err := io.Copy(dst, src)
	return err
}
