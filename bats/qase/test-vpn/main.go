// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

// Command test-vpn runs both ends of a WireGuard VPN on one machine. The server
// end has a DNS server and a private registry, so vpn.bats can check that
// Rancher Desktop reaches them through the host's VPN.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"
)

const (
	controlAddr    = "127.0.0.1:47613"
	requestTimeout = 10 * time.Second
	usage          = `usage:
  test-vpn serve --dir DIR              run both VPN ends and write DIR/ca.crt (needs root or administrator rights)
  test-vpn ctl up|down|log|nonce|stop   control the running daemon`
)

func main() {
	if err := runCommand(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "test-vpn:", err)
		os.Exit(1)
	}
}

func runCommand(args []string) error {
	switch {
	case len(args) > 0 && args[0] == "serve":
		flags := flag.NewFlagSet("serve", flag.ExitOnError)
		dir := flags.String("dir", "", "directory for ca.crt")
		_ = flags.Parse(args[1:])
		if *dir == "" || flags.NArg() > 0 {
			return errors.New(usage)
		}
		return serve(*dir)
	case len(args) == 2 && args[0] == "ctl":
		output, err := ctl("http://"+controlAddr, args[1])
		if err != nil {
			return err
		}
		fmt.Print(output)
		return nil
	default:
		return errors.New(usage)
	}
}

func serve(dir string) error {
	v, err := newVPN(dir, realHost{})
	if err != nil {
		return err
	}
	defer v.close()

	listener, err := new(net.ListenConfig).Listen(context.Background(), "tcp", controlAddr)
	if err != nil {
		return err
	}
	log.Printf("control listener on %s", controlAddr)
	return v.serveControl(listener)
}

// serveControl answers `test-vpn ctl` until it gets a stop command or a signal.
func (v *vpn) serveControl(listener net.Listener) error {
	stop := make(chan struct{}, 1)
	server := &http.Server{Handler: v.controlHandler(stop), ReadHeaderTimeout: requestTimeout}
	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()

	signals := make(chan os.Signal, 1)
	signal.Notify(signals, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(signals)
	select {
	case err := <-failed:
		return err
	case sig := <-signals:
		log.Printf("stopping on %v", sig)
	case <-stop:
		log.Print("stopping on request")
	}
	// Shutdown waits until the answer to the stop command has been sent.
	ctx, cancel := context.WithTimeout(context.Background(), requestTimeout)
	defer cancel()
	return server.Shutdown(ctx)
}

// controlHandler answers `test-vpn ctl`. A failing command returns its error
// as the response body, with status 500. The stop command also sends to stop.
func (v *vpn) controlHandler(stop chan<- struct{}) http.Handler {
	commands := map[string]func() (string, error){
		"up":    func() (string, error) { return "VPN is up\n", v.up() },
		"down":  func() (string, error) { return "VPN is down\n", v.down() },
		"log":   func() (string, error) { return v.requests.String(), nil },
		"nonce": func() (string, error) { return v.nonce + "\n", nil },
		"stop": func() (string, error) {
			err := v.down()
			select {
			case stop <- struct{}{}:
			default: // The daemon is already stopping.
			}
			return "test-vpn is stopping\n", err
		},
	}
	mux := http.NewServeMux()
	for name, command := range commands {
		mux.HandleFunc("/"+name, func(w http.ResponseWriter, _ *http.Request) {
			output, err := command()
			if err != nil {
				log.Printf("%s failed: %v", name, err)
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
			_, _ = io.WriteString(w, output)
		})
	}
	return mux
}

// ctl sends one command to the daemon and returns its output.
func ctl(baseURL, command string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, baseURL+"/"+command, http.NoBody)
	if err != nil {
		return "", fmt.Errorf("ctl %s: %w", command, err)
	}
	resp, err := http.DefaultClient.Do(request)
	if err != nil {
		return "", fmt.Errorf("ctl %s: %w", command, err)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		return "", fmt.Errorf("ctl %s: %w", command, err)
	}
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("ctl %s: %s\n%s", command, resp.Status, body)
	}
	return string(body), nil
}
