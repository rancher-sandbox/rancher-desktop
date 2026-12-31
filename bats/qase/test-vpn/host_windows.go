// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import (
	"fmt"
	"os"
	"slices"
	"strings"
)

const tunName = "test-vpn"

func (realHost) configure(ifname string) error {
	return runTools(
		[]string{"netsh", "interface", "ipv4", "set", "subinterface", ifname, fmt.Sprintf("mtu=%d", tunnelMTU), "store=active"},
		// The /24 mask makes Windows add the route to the VPN subnet.
		[]string{"netsh", "interface", "ipv4", "set", "address", "name=" + ifname, "source=static",
			"address=" + clientIP, "mask=255.255.255.0", "store=active"},
		powershell("Add-DnsClientNrptRule -Namespace '.%s' -NameServers '%s' -Comment '%s'", zone, serverIP, tunName),
		powershell("Clear-DnsClientCache"),
	)
}

// restore removes the DNS rule, which does not belong to the interface.
func (realHost) restore() error {
	return runTools(
		powershell("Get-DnsClientNrptRule | Where-Object Comment -eq '%s' | Remove-DnsClientNrptRule -Force", tunName),
		powershell("Clear-DnsClientCache"),
	)
}

func powershell(format string, args ...any) []string {
	return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
		"$ErrorActionPreference = 'Stop'; " + fmt.Sprintf(format, args...)}
}

// toolEnv drops PSModulePath. When pwsh started the daemon, that variable
// points Windows PowerShell at modules for PowerShell 7.
func toolEnv() []string {
	return slices.DeleteFunc(os.Environ(), func(entry string) bool {
		return strings.HasPrefix(strings.ToUpper(entry), "PSMODULEPATH=")
	})
}
