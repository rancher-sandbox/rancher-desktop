module github.com/rancher-sandbox/rancher-desktop/bats/tests/networking/test-vpn

go 1.27.0

require (
	github.com/google/go-containerregistry v0.22.0
	github.com/miekg/dns v1.1.73
	golang.zx2c4.com/wireguard v0.0.0-20261024220952-b3bc704ef0ee
)

require (
	github.com/docker/cli v29.7.2+incompatible // indirect
	github.com/docker/docker-credential-helpers v0.9.3 // indirect
	github.com/google/btree v1.1.3 // indirect
	github.com/google/go-cmp v0.7.0 // indirect
	github.com/klauspost/compress v1.19.2 // indirect
	github.com/opencontainers/go-digest v1.0.0 // indirect
	github.com/opencontainers/image-spec v1.1.1 // indirect
	github.com/sirupsen/logrus v1.9.4 // indirect
	golang.org/x/crypto v0.59.0 // indirect
	golang.org/x/exp v0.0.0-20231110203233-9a3e6036ecaa // indirect
	golang.org/x/net v0.63.0 // indirect
	golang.org/x/sync v0.23.0 // indirect
	golang.org/x/sys v0.50.0 // indirect
	golang.org/x/time v0.12.0 // indirect
	golang.zx2c4.com/wintun v0.0.0-20230126152724-0fa3db229ce2 // indirect
	gotest.tools/v3 v3.5.2 // indirect
	// Use the gvisor version from src/go/networking here. An older one makes
	// go.work select a newer golang.org/x/exp, also for src/go/networking and
	// src/go/guestagent, which we ship.
	gvisor.dev/gvisor v0.0.0-20260413194555-9680d69bf798 // indirect
)
