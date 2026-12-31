// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"io"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/validate"
	"github.com/miekg/dns"
	"golang.zx2c4.com/wireguard/tun"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

// netstackHost runs the client end on a userspace network stack, so the test
// does not need privileges.
type netstackHost struct{ stack *netstack.Net }

func (h *netstackHost) openTUN() (device tun.Device, err error) {
	device, h.stack, err = netstack.CreateNetTUN(
		[]netip.Addr{netip.MustParseAddr(clientIP)}, []netip.Addr{netip.MustParseAddr(serverIP)}, tunnelMTU)
	return device, err
}
func (h *netstackHost) configure(string) error { return nil }
func (h *netstackHost) restore() error         { return nil }

func TestTunnel(t *testing.T) {
	dir := t.TempDir()
	host := &netstackHost{}
	v, err := newVPN(dir, host)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(v.close)
	listener, err := new(net.ListenConfig).Listen(t.Context(), "tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = listener.Close() })
	served := make(chan error, 1)
	go func() { served <- v.serveControl(listener) }()
	mustCtl := func(t *testing.T, command string) string {
		t.Helper()
		output, err := ctl("http://"+listener.Addr().String(), command)
		if err != nil {
			t.Fatal(err)
		}
		return output
	}
	mustCtl(t, "up")

	for _, network := range []string{"udp", "tcp"} {
		for _, test := range []struct {
			name    string
			qtype   uint16
			rcode   int
			address string
		}{
			{registryName, dns.TypeA, dns.RcodeSuccess, serverIP},
			{registryName, dns.TypeAAAA, dns.RcodeSuccess, ""},
			{"other." + zone, dns.TypeA, dns.RcodeNameError, ""},
			{"example.com", dns.TypeA, dns.RcodeRefused, ""},
		} {
			t.Run("dns/"+network+"/"+test.name+"/"+dns.TypeToString[test.qtype], func(t *testing.T) {
				conn, err := host.stack.Dial(network, serverIP+":53")
				if err != nil {
					t.Fatal(err)
				}
				defer conn.Close()
				client := dns.Client{Net: network, Timeout: 10 * time.Second}
				query := new(dns.Msg).SetQuestion(dns.Fqdn(test.name), test.qtype)
				reply, _, err := client.ExchangeWithConn(query, &dns.Conn{Conn: conn})
				if err != nil {
					t.Fatal(err)
				}
				var address string
				for _, record := range reply.Answer {
					address += record.(*dns.A).A.String()
				}
				if reply.Rcode != test.rcode || address != test.address {
					t.Errorf("got %s %q, want %s %q", dns.RcodeToString[reply.Rcode], address,
						dns.RcodeToString[test.rcode], test.address)
				}
			})
		}
	}

	caPEM, err := os.ReadFile(filepath.Join(dir, "ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(caPEM) {
		t.Fatal("ca.crt does not hold a certificate")
	}
	transport := &http.Transport{
		DialContext:     host.stack.DialContext,
		TLSClientConfig: &tls.Config{RootCAs: roots},
	}

	t.Run("nonce", func(t *testing.T) {
		client := http.Client{Transport: transport, Timeout: 20 * time.Second}
		request, err := http.NewRequestWithContext(t.Context(), http.MethodGet,
			"https://"+registryName+"/nonce?from=test", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		response, err := client.Do(request)
		if err != nil {
			t.Fatal(err)
		}
		defer response.Body.Close()
		body, err := io.ReadAll(response.Body)
		if err != nil {
			t.Fatal(err)
		}
		if want := mustCtl(t, "nonce"); string(body) != want {
			t.Errorf("got nonce %q, want %q", body, want)
		}
	})

	t.Run("pull", func(t *testing.T) {
		reference, err := name.ParseReference(imageName)
		if err != nil {
			t.Fatal(err)
		}
		image, err := remote.Image(reference, remote.WithTransport(transport))
		if err != nil {
			t.Fatal(err)
		}
		if err := validate.Image(image); err != nil {
			t.Error(err)
		}
		config, err := image.ConfigFile()
		if err != nil {
			t.Fatal(err)
		}
		if platform := config.Platform().String(); platform != "linux/"+runtime.GOARCH {
			t.Errorf("got platform %s, want linux/%s", platform, runtime.GOARCH)
		}
	})

	t.Run("log", func(t *testing.T) {
		requests := mustCtl(t, "log")
		for _, want := range []string{
			"DNS udp " + registryName + ". A from " + clientIP + ":",
			"HTTPS GET /nonce?from=test from " + clientIP + ":",
			"HTTPS GET /v2/test/manifests/latest from " + clientIP + ":",
		} {
			if !strings.Contains(requests, want) {
				t.Errorf("the log does not contain %q:\n%s", want, requests)
			}
		}
	})

	dialServer := func(t *testing.T, timeout time.Duration) error {
		t.Helper()
		ctx, cancel := context.WithTimeout(t.Context(), timeout)
		defer cancel()
		conn, err := host.stack.DialContext(ctx, "tcp", serverIP+":443")
		if err == nil {
			conn.Close()
		}
		return err
	}

	t.Run("down", func(t *testing.T) {
		mustCtl(t, "down")
		if dialServer(t, 5*time.Second) == nil {
			t.Error("a new connection succeeded after down")
		}
	})

	t.Run("stop", func(t *testing.T) {
		mustCtl(t, "up")
		// The server ignores a handshake that follows the previous one too closely,
		// and the client only tries again after 5 seconds.
		if err := dialServer(t, 20*time.Second); err != nil {
			t.Fatal(err)
		}
		mustCtl(t, "stop")
		if dialServer(t, 5*time.Second) == nil {
			t.Error("a new connection succeeded after stop")
		}
		select {
		case err := <-served:
			if err != nil {
				t.Error(err)
			}
		case <-time.After(10 * time.Second):
			t.Error("the daemon is still running after stop")
		}
	})
}
