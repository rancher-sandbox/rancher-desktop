// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: SUSE LLC
// SPDX-FileCopyrightText: The Rancher Desktop Authors

package main

import (
	"archive/tar"
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"io"
	"log"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/google/go-containerregistry/pkg/name"
	"github.com/google/go-containerregistry/pkg/registry"
	v1 "github.com/google/go-containerregistry/pkg/v1"
	"github.com/google/go-containerregistry/pkg/v1/empty"
	"github.com/google/go-containerregistry/pkg/v1/mutate"
	"github.com/google/go-containerregistry/pkg/v1/remote"
	"github.com/google/go-containerregistry/pkg/v1/tarball"
	"github.com/miekg/dns"
	"golang.zx2c4.com/wireguard/tun/netstack"
)

const (
	imageName = registryName + "/test:latest"
	// answerTTL keeps resolvers from answering out of their cache after the
	// VPN goes up or down.
	answerTTL = 1
)

// requestLog holds the DNS and HTTPS requests that reached the server end.
type requestLog struct {
	mu    sync.Mutex
	lines strings.Builder
}

func (l *requestLog) addf(format string, args ...any) {
	line := fmt.Sprintf(format, args...)
	log.Print(line)
	l.mu.Lock()
	defer l.mu.Unlock()
	fmt.Fprintf(&l.lines, "%s %s\n", time.Now().UTC().Format("15:04:05.000"), line)
}

func (l *requestLog) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.lines.String()
}

// Write logs what the HTTPS server reports, such as a client that rejects
// the certificate.
func (l *requestLog) Write(message []byte) (int, error) {
	l.addf("HTTPS error: %s", bytes.TrimSpace(message))
	return len(message), nil
}

// startServices serves DNS and HTTPS on the netstack and writes DIR/ca.crt.
func startServices(stack *netstack.Net, dir, nonce string, requests *requestLog) error {
	certificate, caPEM, err := newCertificates()
	if err != nil {
		return fmt.Errorf("creating the certificates: %w", err)
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	caFile := filepath.Join(dir, "ca.crt")
	const caMode = 0o644
	if err := os.WriteFile(caFile, caPEM, caMode); err != nil {
		return err
	}
	// The daemon runs as root, but the test reads the file as a normal user. A
	// strict umask would prevent that.
	if err := os.Chmod(caFile, caMode); err != nil {
		return err
	}
	handler, err := newHTTPHandler(nonce, requests)
	if err != nil {
		return fmt.Errorf("preloading %s: %w", imageName, err)
	}

	dnsUDP, err := stack.ListenUDP(&net.UDPAddr{Port: 53})
	if err != nil {
		return err
	}
	dnsTCP, err := stack.ListenTCP(&net.TCPAddr{Port: 53})
	if err != nil {
		return err
	}
	https, err := stack.ListenTCP(&net.TCPAddr{Port: 443})
	if err != nil {
		return err
	}

	httpServer := &http.Server{
		Handler:           handler,
		TLSConfig:         &tls.Config{Certificates: []tls.Certificate{certificate}},
		ErrorLog:          log.New(requests, "", 0),
		ReadHeaderTimeout: requestTimeout,
	}
	serveInBackground("DNS over UDP", (&dns.Server{PacketConn: dnsUDP, Handler: dnsHandler("udp", requests)}).ActivateAndServe)
	serveInBackground("DNS over TCP", (&dns.Server{Listener: dnsTCP, Handler: dnsHandler("tcp", requests)}).ActivateAndServe)
	serveInBackground("HTTPS", func() error { return httpServer.ServeTLS(https, "", "") })
	return nil
}

func serveInBackground(service string, serve func() error) {
	go func() { log.Printf("%s server stopped: %v", service, serve()) }()
}

func dnsHandler(transport string, requests *requestLog) dns.HandlerFunc {
	return func(w dns.ResponseWriter, query *dns.Msg) {
		reply := new(dns.Msg).SetReply(query)
		reply.Authoritative = true
		var question dns.Question
		if len(query.Question) == 1 {
			question = query.Question[0]
			answerQuestion(reply, question)
		} else {
			reply.Rcode = dns.RcodeFormatError
		}
		requests.addf("DNS %s %s %s from %s: %s, %d answers", transport, question.Name,
			dns.TypeToString[question.Qtype], w.RemoteAddr(), dns.RcodeToString[reply.Rcode], len(reply.Answer))
		if err := w.WriteMsg(reply); err != nil {
			requests.addf("DNS error: %v", err)
		}
	}
}

func answerQuestion(reply *dns.Msg, question dns.Question) {
	queried := strings.ToLower(question.Name)
	if !dns.IsSubDomain(dns.Fqdn(zone), queried) {
		reply.Authoritative = false
		reply.Rcode = dns.RcodeRefused
		return
	}
	header := func(name string, rrtype uint16) dns.RR_Header {
		return dns.RR_Header{Name: name, Rrtype: rrtype, Class: dns.ClassINET, Ttl: answerTTL}
	}
	if queried == dns.Fqdn(registryName) && question.Qtype == dns.TypeA {
		reply.Answer = []dns.RR{&dns.A{Hdr: header(question.Name, dns.TypeA), A: net.ParseIP(serverIP)}}
		return
	}
	if queried != dns.Fqdn(registryName) && queried != dns.Fqdn(zone) {
		reply.Rcode = dns.RcodeNameError
	}
	// Resolvers cache a negative answer for the time given in the SOA record.
	reply.Ns = []dns.RR{&dns.SOA{
		Hdr: header(dns.Fqdn(zone), dns.TypeSOA), Ns: dns.Fqdn(registryName), Mbox: "hostmaster." + dns.Fqdn(zone),
		Serial: 1, Refresh: 60, Retry: 60, Expire: 60, Minttl: answerTTL,
	}}
}

// newHTTPHandler serves /nonce and a registry that holds the test image.
func newHTTPHandler(nonce string, requests *requestLog) (http.Handler, error) {
	images := registry.New(registry.Logger(log.New(io.Discard, "", 0)))
	if err := pushTestImage(images); err != nil {
		return nil, err
	}
	mux := http.NewServeMux()
	mux.Handle("/", images)
	mux.HandleFunc("/nonce", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = fmt.Fprintln(w, nonce)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.addf("HTTPS %s %s from %s", r.Method, r.URL.RequestURI(), r.RemoteAddr)
		mux.ServeHTTP(w, r)
	}), nil
}

// inProcess sends requests straight to a handler, without a network.
type inProcess struct{ handler http.Handler }

func (t inProcess) RoundTrip(r *http.Request) (*http.Response, error) {
	if r.Body == nil {
		r.Body = http.NoBody
	}
	recorder := httptest.NewRecorder()
	t.handler.ServeHTTP(recorder, r)
	response := recorder.Result()
	response.Request = r
	return response, nil
}

func pushTestImage(images http.Handler) error {
	var content bytes.Buffer
	archive := tar.NewWriter(&content)
	text := []byte("test-vpn\n")
	if err := archive.WriteHeader(&tar.Header{Name: "test.txt", Mode: 0o644, Size: int64(len(text))}); err != nil {
		return err
	}
	if _, err := archive.Write(text); err != nil {
		return err
	}
	if err := archive.Close(); err != nil {
		return err
	}
	layer, err := tarball.LayerFromOpener(func() (io.ReadCloser, error) {
		return io.NopCloser(bytes.NewReader(content.Bytes())), nil
	})
	if err != nil {
		return err
	}
	image, err := mutate.ConfigFile(empty.Image, &v1.ConfigFile{
		// The VM has the same architecture as the host.
		OS: "linux", Architecture: runtime.GOARCH,
		RootFS: v1.RootFS{Type: "layers"},
		Config: v1.Config{Cmd: []string{"/test.txt"}},
	})
	if err != nil {
		return err
	}
	image, err = mutate.AppendLayers(image, layer)
	if err != nil {
		return err
	}
	reference, err := name.ParseReference(imageName)
	if err != nil {
		return err
	}
	return remote.Write(reference, image, remote.WithTransport(inProcess{images}))
}

// newCertificates returns a server certificate for registryName, and the CA
// certificate that signed it. Only the CA certificate is in PEM format.
func newCertificates() (tls.Certificate, []byte, error) {
	var none tls.Certificate
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return none, nil, err
	}
	notBefore := time.Now().Add(-time.Hour)
	notAfter := notBefore.Add(7 * 24 * time.Hour)
	ca := &x509.Certificate{
		SerialNumber:          big.NewInt(notBefore.UnixNano()),
		Subject:               pkix.Name{CommonName: "test-vpn CA"},
		NotBefore:             notBefore,
		NotAfter:              notAfter,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, ca, ca, caKey.Public(), caKey)
	if err != nil {
		return none, nil, err
	}
	// CreateCertificate generated a key identifier for the CA, and only the parsed
	// certificate has it. Signing with that one copies the identifier into the
	// server certificate.
	ca, err = x509.ParseCertificate(caDER)
	if err != nil {
		return none, nil, err
	}

	serverKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return none, nil, err
	}
	serverDER, err := x509.CreateCertificate(rand.Reader, &x509.Certificate{
		SerialNumber: big.NewInt(notBefore.UnixNano() + 1),
		Subject:      pkix.Name{CommonName: registryName},
		DNSNames:     []string{registryName},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}, ca, serverKey.Public(), caKey)
	if err != nil {
		return none, nil, err
	}
	caPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: caDER})
	return tls.Certificate{Certificate: [][]byte{serverDER}, PrivateKey: serverKey}, caPEM, nil
}
