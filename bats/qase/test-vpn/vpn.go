// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import (
	"context"
	"crypto/ecdh"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"net/netip"
	"os/exec"
	"strings"
	"sync"
	"time"

	"golang.zx2c4.com/wireguard/conn"
	"golang.zx2c4.com/wireguard/device"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const (
	serverIP     = "10.213.77.1"
	clientIP     = "10.213.77.2"
	vpnSubnet    = "10.213.77.0/24"
	zone         = "rdvpn.test"
	registryName = "registry." + zone
	tunnelMTU    = 1420
)

// hostNetwork is the network stack behind the client end.
type hostNetwork interface {
	openTUN() (tun.Device, error)
	// configure sets the address, the route and split DNS.
	configure(ifname string) error
	// restore removes the settings that outlive the TUN device.
	restore() error
}

// vpn is a server end that runs all the time, and a client end that comes and
// goes with up and down.
type vpn struct {
	nonce        string
	requests     *requestLog
	server       *device.Device
	clientConfig string
	host         hostNetwork

	mu     sync.Mutex
	client *device.Device // nil while the VPN is down
}

func newVPN(dir string, host hostNetwork) (*vpn, error) {
	v := &vpn{nonce: rand.Text(), requests: &requestLog{}, host: host}

	serverPrivate, serverPublic, err := newKeyPair()
	if err != nil {
		return nil, err
	}
	clientPrivate, clientPublic, err := newKeyPair()
	if err != nil {
		return nil, err
	}

	serverTUN, stack, err := netstack.CreateNetTUN([]netip.Addr{netip.MustParseAddr(serverIP)}, nil, tunnelMTU)
	if err != nil {
		return nil, fmt.Errorf("creating the server's netstack: %w", err)
	}
	v.server, err = startDevice("server", serverTUN, fmt.Sprintf(
		"private_key=%s\npublic_key=%s\nallowed_ip=%s/32\n", serverPrivate, clientPublic, clientIP))
	if err != nil {
		return nil, err
	}
	port, err := listenPort(v.server)
	if err != nil {
		v.close()
		return nil, err
	}
	v.clientConfig = fmt.Sprintf("private_key=%s\npublic_key=%s\nendpoint=127.0.0.1:%s\nallowed_ip=%s\n",
		clientPrivate, serverPublic, port, vpnSubnet)

	if err := startServices(stack, dir, v.nonce, v.requests); err != nil {
		v.close()
		return nil, err
	}
	return v, nil
}

func (v *vpn) up() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.client != nil {
		return nil
	}

	clientTUN, err := v.host.openTUN()
	if err != nil {
		return fmt.Errorf("creating the client's TUN device: %w", err)
	}
	client, err := startDevice("client", clientTUN, v.clientConfig)
	if err != nil {
		return err
	}
	ifname, err := clientTUN.Name()
	if err == nil {
		err = v.host.configure(ifname)
	}
	if err != nil {
		err = errors.Join(err, v.host.restore())
		client.Close()
		return err
	}
	v.client = client
	log.Printf("VPN is up on %s", ifname)
	return nil
}

func (v *vpn) down() error {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.client == nil {
		return nil
	}
	err := v.host.restore()
	v.client.Close()
	v.client = nil
	log.Print("VPN is down")
	return err
}

func (v *vpn) close() {
	if err := v.down(); err != nil {
		log.Printf("down failed: %v", err)
	}
	v.server.Close()
}

// startDevice starts a WireGuard device. It takes ownership of tunDevice.
func startDevice(name string, tunDevice tun.Device, config string) (*device.Device, error) {
	dev := device.NewDevice(tunDevice, conn.NewStdNetBind(), device.NewLogger(device.LogLevelVerbose, name+": "))
	err := dev.IpcSet(config)
	if err == nil {
		err = dev.Up()
	}
	if err != nil {
		dev.Close()
		return nil, fmt.Errorf("starting the %s's WireGuard device: %w", name, err)
	}
	return dev, nil
}

func listenPort(dev *device.Device) (string, error) {
	state, err := dev.IpcGet()
	if err != nil {
		return "", err
	}
	for line := range strings.Lines(state) {
		if port, found := strings.CutPrefix(strings.TrimSpace(line), "listen_port="); found {
			return port, nil
		}
	}
	return "", errors.New("the server's WireGuard device does not report a listen port")
}

// newKeyPair returns a WireGuard key pair in the hex form that IpcSet takes.
func newKeyPair() (private, public string, err error) {
	key, err := ecdh.X25519().GenerateKey(rand.Reader)
	if err != nil {
		return "", "", err
	}
	return hex.EncodeToString(key.Bytes()), hex.EncodeToString(key.PublicKey().Bytes()), nil
}

// realHost is the machine's own network stack. Each platform has its own
// configure and restore.
type realHost struct{}

func (realHost) openTUN() (tun.Device, error) {
	return tun.CreateTUN(tunName, tunnelMTU)
}

// runTool runs a system command and logs it. The error includes the command
// and its output.
func runTool(stdin, name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Stdin = strings.NewReader(stdin)
	cmd.Env = toolEnv()
	output, err := cmd.CombinedOutput()
	log.Printf("$ %s\n%s%s", cmd, stdin, output)
	if err != nil {
		return "", fmt.Errorf("%s: %w\n%s", cmd, err, output)
	}
	return string(output), nil
}

// runTools runs commands in order until one fails.
func runTools(commands ...[]string) error {
	for _, command := range commands {
		if _, err := runTool("", command[0], command[1:]...); err != nil {
			return err
		}
	}
	return nil
}
