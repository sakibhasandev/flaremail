// Package tlsconf provides the proxy's TLS certificate: from files, or from
// Let's Encrypt through ACME HTTP-01 with the certificate cached on disk.
// The certificate is the only thing the proxy stores.
package tlsconf

import (
	"context"
	"crypto/tls"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"golang.org/x/crypto/acme"
	"golang.org/x/crypto/acme/autocert"
)

// Options select where the certificate comes from.
type Options struct {
	Hostname string
	// CertFile and KeyFile, when set, are used instead of ACME. They are
	// read again when they change on disk.
	CertFile, KeyFile string
	// CacheDir holds ACME account keys and certificates.
	CacheDir string
	// Email is passed to the ACME CA for expiry notices (optional).
	Email string
	// DirectoryURL overrides the ACME directory (optional).
	DirectoryURL string
}

// Provider gives TLS configurations, and for ACME, the HTTP handler that
// answers HTTP-01 challenges.
type Provider struct {
	getCert func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	manager *autocert.Manager

	// For ACME: fetch asks autocert. Until it has given a certificate once
	// (ready), obtaining is held by the one call allowed to wait for it.
	fetch     func(*tls.ClientHelloInfo) (*tls.Certificate, error)
	obtaining sync.Mutex
	ready     atomic.Bool
}

// errCertPending fails a handshake while the first certificate is being
// obtained.
var errCertPending = errors.New("the TLS certificate is still being obtained, try again shortly")

// New sets up the certificate source.
func New(opts Options, log *slog.Logger) (*Provider, error) {
	if opts.CertFile != "" || opts.KeyFile != "" {
		if opts.CertFile == "" || opts.KeyFile == "" {
			return nil, errors.New("TLS_CERT_FILE and TLS_KEY_FILE must be set together")
		}
		fc := &fileCert{cert: opts.CertFile, key: opts.KeyFile, log: log}
		if err := fc.load(); err != nil {
			return nil, err
		}
		return &Provider{getCert: fc.get}, nil
	}
	if opts.Hostname == "" {
		return nil, errors.New("PROXY_HOSTNAME is required for ACME certificates")
	}
	if err := os.MkdirAll(opts.CacheDir, 0o700); err != nil {
		return nil, fmt.Errorf("certificate cache %s: %w", opts.CacheDir, err)
	}
	m := &autocert.Manager{
		Prompt:     autocert.AcceptTOS,
		HostPolicy: autocert.HostWhitelist(opts.Hostname),
		Cache:      autocert.DirCache(opts.CacheDir),
		Email:      opts.Email,
	}
	if opts.DirectoryURL != "" {
		m.Client = &acme.Client{DirectoryURL: opts.DirectoryURL}
	}
	host := strings.ToLower(opts.Hostname)
	p := &Provider{
		manager: m,
		fetch: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			// Some mail apps send no SNI; the proxy has one name anyway.
			if hello.ServerName == "" {
				copied := *hello
				copied.ServerName = host
				hello = &copied
			}
			return m.GetCertificate(hello)
		},
	}
	p.getCert = func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
		return p.acmeCert(hello, false)
	}
	return p, nil
}

// acmeCert gets the certificate from autocert. Until it has been obtained
// once, only one call at a time goes to autocert; the others fail at once
// unless wait is set. autocert would make them wait for the issuance in
// progress, which ignores the handshake's deadline and can take up to five
// minutes: their goroutines would outlive the connections they serve.
// TLS-ALPN-01 challenge lookups never wait, so they go straight through.
func (p *Provider) acmeCert(hello *tls.ClientHelloInfo, wait bool) (*tls.Certificate, error) {
	if !p.ready.Load() && !slices.Equal(hello.SupportedProtos, []string{acme.ALPNProto}) {
		if wait {
			p.obtaining.Lock()
		} else if !p.obtaining.TryLock() {
			return nil, errCertPending
		}
		defer p.obtaining.Unlock()
	}
	cert, err := p.fetch(hello)
	if err == nil {
		p.ready.Store(true)
	}
	return cert, err
}

// Config returns a TLS server configuration.
func (p *Provider) Config() *tls.Config {
	return &tls.Config{
		GetCertificate: p.getCert,
		MinVersion:     tls.VersionTLS12,
	}
}

// HTTPHandler answers ACME HTTP-01 challenges, or nil when certificates come
// from files.
func (p *Provider) HTTPHandler() http.Handler {
	if p.manager == nil {
		return nil
	}
	fallback := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "flaremail proxy: this port only answers certificate checks", http.StatusNotFound)
	})
	return p.manager.HTTPHandler(fallback)
}

// Warm obtains or renews the certificate ahead of the first connection.
func (p *Provider) Warm(ctx context.Context, hostname string, log *slog.Logger) {
	if p.manager == nil {
		return
	}
	for attempt := 0; ; attempt++ {
		_, err := p.acmeCert(&tls.ClientHelloInfo{ServerName: hostname, CipherSuites: []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256}}, true)
		if err == nil {
			log.Info("TLS certificate ready", "hostname", hostname)
			return
		}
		wait := warmRetry(attempt)
		log.Error("getting TLS certificate failed", "hostname", hostname, "err", err, "retry_in", wait)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// warmRetry is the wait after the attempt-th failure to get the certificate:
// a minute, doubling up to an hour.
func warmRetry(attempt int) time.Duration {
	// Shifting by more would overflow from attempt 28 on, to a negative and
	// then a zero wait: retries with no gap.
	return min(time.Minute<<min(attempt, 6), time.Hour)
}

// fileCert serves a certificate from files and reloads it when they change.
type fileCert struct {
	cert, key string
	log       *slog.Logger

	mu      sync.Mutex
	current *tls.Certificate
	modTime time.Time
	checked time.Time
}

func (f *fileCert) load() error {
	c, err := tls.LoadX509KeyPair(f.cert, f.key)
	if err != nil {
		return fmt.Errorf("loading TLS certificate: %w", err)
	}
	info, err := os.Stat(f.cert)
	if err != nil {
		return err
	}
	f.current, f.modTime = &c, info.ModTime()
	return nil
}

func (f *fileCert) get(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if time.Since(f.checked) > time.Minute {
		f.checked = time.Now()
		if info, err := os.Stat(f.cert); err == nil && !info.ModTime().Equal(f.modTime) {
			if err := f.load(); err != nil {
				f.log.Error("reloading TLS certificate failed; keeping the old one", "err", err)
			} else {
				f.log.Info("TLS certificate reloaded")
			}
		}
	}
	return f.current, nil
}
