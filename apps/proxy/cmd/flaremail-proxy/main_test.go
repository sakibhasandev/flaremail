package main

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
