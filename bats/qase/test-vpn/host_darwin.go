// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import (
	"fmt"
	"os"
)

const (
	// The kernel picks the number.
	tunName = "utun"
	dnsKey  = "State:/Network/Service/test-vpn/DNS"
)

func (realHost) configure(ifname string) error {
	err := runTools(
		[]string{"/sbin/ifconfig", ifname, "inet", clientIP + "/32", clientIP, "alias"},
		[]string{"/sbin/ifconfig", ifname, "up"},
		[]string{"/sbin/route", "-n", "add", "-inet", "-net", vpnSubnet, "-interface", ifname},
	)
	if err != nil {
		return err
	}
	return scutil(fmt.Sprintf(`d.init
d.add ServerAddresses * %s
d.add SupplementalMatchDomains * %s
set %s
`, serverIP, zone, dnsKey))
}

func (realHost) restore() error {
	return scutil("remove " + dnsKey + "\n")
}

// scutil passes commands to the scutil tool. The tool exits with status 0 even
// when a command fails. The commands used here don't print anything on success,
// so any output counts as an error.
func scutil(commands string) error {
	output, err := runTool(commands, "/usr/sbin/scutil")
	if err == nil && output != "" {
		err = fmt.Errorf("scutil: %s\ncommands:\n%s", output, commands)
	}
	return err
}

func toolEnv() []string { return os.Environ() }
