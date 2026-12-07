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
	"strings"
	"sync"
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
}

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
	return &Provider{
		manager: m,
		getCert: func(hello *tls.ClientHelloInfo) (*tls.Certificate, error) {
			// Some mail apps send no SNI; the proxy has one name anyway.
			if hello.ServerName == "" {
				copied := *hello
				copied.ServerName = host
				hello = &copied
			}
			return m.GetCertificate(hello)
		},
	}, nil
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
		_, err := p.getCert(&tls.ClientHelloInfo{ServerName: hostname, CipherSuites: []uint16{tls.TLS_ECDHE_ECDSA_WITH_AES_128_GCM_SHA256}})
		if err == nil {
			log.Info("TLS certificate ready", "hostname", hostname)
			return
		}
		wait := min(time.Minute<<attempt, time.Hour)
		log.Error("getting TLS certificate failed", "hostname", hostname, "err", err, "retry_in", wait)
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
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
