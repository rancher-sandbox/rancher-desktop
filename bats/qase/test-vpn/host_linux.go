// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import "os"

const (
	tunName = "test-vpn"
	ipTool  = "ip"
)

func (realHost) configure(ifname string) error {
	return runTools(
		[]string{ipTool, "address", "add", clientIP + "/32", "dev", ifname},
		[]string{ipTool, "link", "set", ifname, "up"},
		[]string{ipTool, "route", "add", vpnSubnet, "dev", ifname},
		[]string{"resolvectl", "dns", ifname, serverIP},
		[]string{"resolvectl", "domain", ifname, "~" + zone},
	)
}

// restore has nothing to do, because the address, the route and the resolver
// settings all belong to the interface.
func (realHost) restore() error { return nil }

func toolEnv() []string { return os.Environ() }
