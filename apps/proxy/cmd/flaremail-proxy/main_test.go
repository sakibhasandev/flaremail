package main

import (
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/flaremail/flaremail/apps/proxy/internal/config"
)

func TestHTTPHandler(t *testing.T) {
	acme := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte("acme " + r.URL.Path))
	})
	h := httpHandler(acme, "0123456789ab")

	get := func(method, path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
		return rec
	}

	rec := get(http.MethodGet, VersionPath)
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"version":"0123456789ab"}` {
		t.Fatalf("version: %d %q", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
		t.Fatalf("version content type %q", ct)
	}

	// Everything else, challenges included, goes to ACME.
	if body := get(http.MethodGet, "/.well-known/acme-challenge/token").Body.String(); body != "acme /.well-known/acme-challenge/token" {
		t.Fatalf("challenge: %q", body)
	}
	if body := get(http.MethodGet, "/").Body.String(); body != "acme /" {
		t.Fatalf("root: %q", body)
	}
	if body := get(http.MethodPost, VersionPath).Body.String(); body != "acme "+VersionPath {
		t.Fatalf("POST version: %q", body)
	}
}

// With certificate files there is no ACME handler, but port 80 still says
// which version runs.
func TestHTTPHandlerWithoutACME(t *testing.T) {
	h := httpHandler(nil, "0123456789ab")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, VersionPath, nil))
	if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != `{"version":"0123456789ab"}` {
		t.Fatalf("version: %d %q", rec.Code, rec.Body.String())
	}
	rec = httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/.well-known/acme-challenge/token", nil))
	if rec.Code != http.StatusNotFound || !strings.Contains(rec.Body.String(), "flaremail proxy") {
		t.Fatalf("other path: %d %q", rec.Code, rec.Body.String())
	}
}

func TestListenHTTP(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	busy, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer busy.Close()

	// With certificate files the port is still opened, for the version.
	files := &config.Config{HTTP: "127.0.0.1:0", CertFile: "cert.pem", KeyFile: "key.pem"}
	ln, err := listenHTTP(files, log)
	if err != nil || ln == nil {
		t.Fatalf("certificate files: %v, %v", ln, err)
	}
	ln.Close()
	// If something else has it, the proxy runs without it.
	files.HTTP = busy.Addr().String()
	if ln, err := listenHTTP(files, log); err != nil || ln != nil {
		t.Fatalf("certificate files, port taken: %v, %v", ln, err)
	}
	// Let's Encrypt cannot work without it.
	acme := &config.Config{HTTP: busy.Addr().String()}
	if _, err := listenHTTP(acme, log); err == nil {
		t.Fatal("ACME with the port taken should fail")
	}
	if ln, err := listenHTTP(&config.Config{}, log); err != nil || ln != nil {
		t.Fatalf("off: %v, %v", ln, err)
	}
}

// Port 80 is open to anyone: no stage of a connection may last forever,
// including a keep-alive connection that sends nothing more.
func TestNewHTTPServerTimeouts(t *testing.T) {
	srv := newHTTPServer(http.NotFoundHandler())
	for name, d := range map[string]time.Duration{
		"ReadHeaderTimeout": srv.ReadHeaderTimeout,
		"ReadTimeout":       srv.ReadTimeout,
		"WriteTimeout":      srv.WriteTimeout,
		"IdleTimeout":       srv.IdleTimeout,
	} {
		if d <= 0 || d > 5*time.Minute {
			t.Errorf("%s = %v", name, d)
		}
	}
}
