// Command flaremail-proxy lets ordinary mail apps use a flaremail
// deployment. It accepts IMAP (993), POP3 (995) and SMTP submission (465,
// 587) and turns each command into calls to the Worker's HTTP API. It stores
// nothing but its TLS certificate.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
	"github.com/flaremail/flaremail/apps/proxy/internal/config"
	"github.com/flaremail/flaremail/apps/proxy/internal/connlimit"
	"github.com/flaremail/flaremail/apps/proxy/internal/imapbackend"
	"github.com/flaremail/flaremail/apps/proxy/internal/pop3"
	"github.com/flaremail/flaremail/apps/proxy/internal/smtpbackend"
	"github.com/flaremail/flaremail/apps/proxy/internal/tlsconf"
)

// version is set at build time with -ldflags "-X main.version=…".
var version = "dev"

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, "flaremail-proxy:", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := config.Load(os.Getenv)
	if err != nil {
		return err
	}
	log := newLogger(cfg.LogLevel)
	api.UserAgent = "flaremail-proxy/" + version
	if cfg.InsecureAPI() {
		log.Warn("FLAREMAIL_API_URL uses plain HTTP to a remote host: app passwords and mail would travel unencrypted")
	}

	client, err := api.NewClient(cfg.APIURL)
	if err != nil {
		return err
	}
	certs, err := tlsconf.New(tlsconf.Options{
		Hostname:     cfg.Hostname,
		CertFile:     cfg.CertFile,
		KeyFile:      cfg.KeyFile,
		CacheDir:     cfg.DataDir,
		Email:        cfg.ACMEEmail,
		DirectoryURL: cfg.ACMEDirectory,
	}, log)
	if err != nil {
		return err
	}
	tlsConfig := certs.Config()

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	var (
		closers []func() error
		wg      sync.WaitGroup
		fatal   = make(chan error, 8)
	)
	serve := func(name, addr string, ln net.Listener, serveFn func(net.Listener) error) {
		log.Info("listening", "service", name, "addr", addr)
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := serveFn(ln); err != nil && !errors.Is(err, net.ErrClosed) && ctx.Err() == nil {
				fatal <- fmt.Errorf("%s: %w", name, err)
			}
		}()
	}
	// One cap covers all the mail listeners. It counts raw TCP connections,
	// so a client stalling the TLS handshake counts too.
	limiter := connlimit.New(cfg.MaxConns, cfg.MaxConnsPerIP, log)
	listenMail := func(addr string) (net.Listener, error) {
		ln, err := net.Listen("tcp", addr)
		if err != nil {
			return nil, err
		}
		return limiter.Listener(ln), nil
	}
	listenTLS := func(addr string) (net.Listener, error) {
		ln, err := listenMail(addr)
		if err != nil {
			return nil, err
		}
		return tlsconf.NewListener(ln, tlsConfig, tlsconf.HandshakeTimeout, log), nil
	}

	// Port 80 tells flaremail which version runs, so that it can offer
	// updates, and with Let's Encrypt answers its HTTP-01 challenges.
	httpLn, err := listenHTTP(cfg, log)
	if err != nil {
		return err
	}
	if httpLn != nil {
		srv := newHTTPServer(httpHandler(certs.HTTPHandler(), version))
		closers = append(closers, srv.Close)
		serve("http", cfg.HTTP, httpLn, func(l net.Listener) error {
			if err := srv.Serve(l); !errors.Is(err, http.ErrServerClosed) {
				return err
			}
			return nil
		})
	}
	if cfg.UsesACME() {
		go certs.Warm(ctx, cfg.Hostname, log)
	}

	if cfg.IMAPS != "" {
		ln, err := listenTLS(cfg.IMAPS)
		if err != nil {
			return fmt.Errorf("IMAP listener: %w", err)
		}
		srv := (&imapbackend.Backend{API: client, Log: log}).NewServer()
		closers = append(closers, srv.Close)
		serve("imaps", cfg.IMAPS, ln, srv.Serve)
	}
	if cfg.POP3S != "" {
		ln, err := listenTLS(cfg.POP3S)
		if err != nil {
			return fmt.Errorf("POP3 listener: %w", err)
		}
		srv := &pop3.Server{API: client, Log: log}
		closers = append(closers, srv.Close)
		serve("pop3s", cfg.POP3S, ln, srv.Serve)
	}
	if cfg.SMTPS != "" || cfg.Submission != "" {
		srv := (&smtpbackend.Backend{API: client, Log: log}).NewServer(cfg.Hostname, tlsConfig)
		closers = append(closers, srv.Close)
		if cfg.SMTPS != "" {
			ln, err := listenTLS(cfg.SMTPS)
			if err != nil {
				return fmt.Errorf("SMTPS listener: %w", err)
			}
			serve("smtps", cfg.SMTPS, ln, srv.Serve)
		}
		if cfg.Submission != "" {
			ln, err := listenMail(cfg.Submission)
			if err != nil {
				return fmt.Errorf("submission listener: %w", err)
			}
			serve("submission (STARTTLS)", cfg.Submission, ln, srv.Serve)
		}
	}
	log.Info("flaremail proxy started", "version", version, "hostname", cfg.Hostname, "api", client.BaseURL(),
		"max_connections", cfg.MaxConns, "max_connections_per_ip", cfg.MaxConnsPerIP)

	var result error
	select {
	case <-ctx.Done():
		log.Info("shutting down")
	case result = <-fatal:
		log.Error("listener failed", "err", result)
	}
	for _, c := range closers {
		_ = c()
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
	}
	return result
}

// listenHTTP opens HTTP_ADDR, or returns a nil listener when it is off. Let's
// Encrypt needs the port; with certificate files it only serves the version,
// and the host may use it for something else, so failing to get it is only
// logged.
func listenHTTP(cfg *config.Config, log *slog.Logger) (net.Listener, error) {
	if cfg.HTTP == "" {
		if cfg.UsesACME() {
			log.Warn("HTTP_ADDR is off: Let's Encrypt cannot reach the proxy to issue or renew its certificate")
		}
		return nil, nil
	}
	ln, err := net.Listen("tcp", cfg.HTTP)
	if err != nil {
		if cfg.UsesACME() {
			return nil, fmt.Errorf("listening for ACME on %s: %w", cfg.HTTP, err)
		}
		log.Warn("cannot listen on HTTP_ADDR: flaremail will not see which version runs, nor offer updates", "addr", cfg.HTTP, "err", err)
		return nil, nil
	}
	return ln, nil
}

// newHTTPServer returns the port 80 server. Its requests and answers are
// tiny, so every stage gets a short limit, and idle keep-alive connections are
// closed rather than held open.
func newHTTPServer(h http.Handler) *http.Server {
	return &http.Server{
		Handler:           h,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       time.Minute,
		MaxHeaderBytes:    16 << 10,
	}
}

// VersionPath is where port 80 says which version of the proxy runs. flaremail
// reads it to offer an update under Admin, Mail apps.
const VersionPath = "/flaremail-proxy/version"

// httpHandler serves port 80: the proxy's version, and ACME challenges when
// acme is not nil (certificates from Let's Encrypt).
func httpHandler(acme http.Handler, version string) http.Handler {
	if acme == nil {
		acme = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			http.Error(w, "flaremail proxy: this port only says which version runs", http.StatusNotFound)
		})
	}
	body, _ := json.Marshal(struct {
		Version string `json:"version"`
	}{version})
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+VersionPath, func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		_, _ = w.Write(body)
	})
	mux.Handle("/", acme)
	return mux
}

func newLogger(level string) *slog.Logger {
	var l slog.Level
	switch level {
	case "debug":
		l = slog.LevelDebug
	case "warn":
		l = slog.LevelWarn
	case "error":
		l = slog.LevelError
	default:
		l = slog.LevelInfo
	}
	return slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: l}))
}
