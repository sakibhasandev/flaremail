// Package config reads the proxy's settings from environment variables.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

// Config holds the proxy's settings.
type Config struct {
	// Hostname is the proxy's own DNS name, such as mail.example.com.
	Hostname string
	// APIURL is the Worker's API hostname, such as https://mailapi.example.com.
	APIURL string
	// DataDir caches the ACME certificate.
	DataDir string
	// CertFile and KeyFile replace ACME with a given certificate.
	CertFile, KeyFile string
	ACMEEmail         string
	ACMEDirectory     string

	// Listen addresses; empty disables a listener.
	IMAPS, POP3S, SMTPS, Submission, HTTP string

	// MaxConns and MaxConnsPerIP cap the open connections to the mail
	// listeners, in total and from one client address; 0 means no cap.
	MaxConns, MaxConnsPerIP int

	LogLevel string
}

const off = "off"

// Default connection caps. A mail app opens a few connections per account
// (more for IMAP), and an office behind one address may have dozens of them.
const (
	DefaultMaxConns      = 2000
	DefaultMaxConnsPerIP = 100
)

// Load reads the configuration. getenv is os.Getenv in production.
func Load(getenv func(string) string) (*Config, error) {
	get := func(key, def string) string {
		if v := strings.TrimSpace(getenv(key)); v != "" {
			return v
		}
		return def
	}
	addr := func(key, def string) string {
		v := get(key, def)
		if strings.EqualFold(v, off) {
			return ""
		}
		return v
	}
	c := &Config{
		Hostname:      strings.ToLower(get("PROXY_HOSTNAME", "")),
		APIURL:        get("FLAREMAIL_API_URL", ""),
		DataDir:       get("DATA_DIR", "/data"),
		CertFile:      get("TLS_CERT_FILE", ""),
		KeyFile:       get("TLS_KEY_FILE", ""),
		ACMEEmail:     get("ACME_EMAIL", ""),
		ACMEDirectory: get("ACME_DIRECTORY_URL", ""),
		IMAPS:         addr("IMAPS_ADDR", ":993"),
		POP3S:         addr("POP3S_ADDR", ":995"),
		SMTPS:         addr("SMTPS_ADDR", ":465"),
		Submission:    addr("SUBMISSION_ADDR", ":587"),
		HTTP:          addr("HTTP_ADDR", ":80"),
		LogLevel:      strings.ToLower(get("LOG_LEVEL", "info")),
	}
	var problems []string
	count := func(key string, def int) int {
		v := get(key, strconv.Itoa(def))
		n, err := strconv.Atoi(v)
		if err != nil || n < 0 {
			problems = append(problems, fmt.Sprintf("%s %q must be a whole number, 0 for no limit", key, v))
		}
		return n
	}
	c.MaxConns = count("MAX_CONNECTIONS", DefaultMaxConns)
	c.MaxConnsPerIP = count("MAX_CONNECTIONS_PER_IP", DefaultMaxConnsPerIP)
	if c.Hostname == "" {
		problems = append(problems, "PROXY_HOSTNAME is required (the proxy's own hostname, such as mail.example.com)")
	} else if strings.ContainsAny(c.Hostname, "/: ") {
		problems = append(problems, "PROXY_HOSTNAME must be a bare hostname, such as mail.example.com")
	}
	if c.APIURL == "" {
		problems = append(problems, "FLAREMAIL_API_URL is required (the Worker's API hostname, such as https://mailapi.example.com)")
	} else if u, err := url.Parse(c.APIURL); err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Host == "" {
		problems = append(problems, "FLAREMAIL_API_URL must be an http(s) URL")
	}
	if (c.CertFile == "") != (c.KeyFile == "") {
		problems = append(problems, "TLS_CERT_FILE and TLS_KEY_FILE must be set together")
	}
	if c.IMAPS == "" && c.POP3S == "" && c.SMTPS == "" && c.Submission == "" {
		problems = append(problems, "every mail listener is turned off")
	}
	switch c.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		problems = append(problems, fmt.Sprintf("LOG_LEVEL %q is not one of debug, info, warn, error", c.LogLevel))
	}
	if len(problems) > 0 {
		return nil, errors.New(strings.Join(problems, "; "))
	}
	return c, nil
}

// UsesACME reports whether the certificate comes from Let's Encrypt.
func (c *Config) UsesACME() bool { return c.CertFile == "" }

// InsecureAPI reports whether the API URL is plain HTTP to a host other than
// the local machine, which would send passwords unencrypted.
func (c *Config) InsecureAPI() bool {
	u, err := url.Parse(c.APIURL)
	if err != nil || u.Scheme != "http" {
		return false
	}
	switch u.Hostname() {
	case "localhost", "127.0.0.1", "::1":
		return false
	}
	return true
}
