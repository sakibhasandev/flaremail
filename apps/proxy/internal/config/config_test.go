package config

import (
	"strings"
	"testing"
)

func env(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

func TestDefaults(t *testing.T) {
	c, err := Load(env(map[string]string{
		"PROXY_HOSTNAME":    "Mail.Example.com",
		"FLAREMAIL_API_URL": "https://mailapi.example.com",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if c.Hostname != "mail.example.com" || c.DataDir != "/data" || c.IMAPS != ":993" || c.POP3S != ":995" ||
		c.SMTPS != ":465" || c.Submission != ":587" || c.HTTP != ":80" || !c.UsesACME() || c.InsecureAPI() ||
		c.MaxConns != DefaultMaxConns || c.MaxConnsPerIP != DefaultMaxConnsPerIP {
		t.Errorf("unexpected defaults: %+v", c)
	}
}

func TestOverridesAndOff(t *testing.T) {
	c, err := Load(env(map[string]string{
		"PROXY_HOSTNAME":         "localhost",
		"FLAREMAIL_API_URL":      "http://127.0.0.1:8788",
		"TLS_CERT_FILE":          "/tmp/c.pem",
		"TLS_KEY_FILE":           "/tmp/k.pem",
		"IMAPS_ADDR":             ":1993",
		"HTTP_ADDR":              "off",
		"MAX_CONNECTIONS":        "0",
		"MAX_CONNECTIONS_PER_IP": " 500 ",
	}))
	if err != nil {
		t.Fatal(err)
	}
	if c.IMAPS != ":1993" || c.HTTP != "" || c.UsesACME() || c.InsecureAPI() || c.MaxConns != 0 || c.MaxConnsPerIP != 500 {
		t.Errorf("unexpected config: %+v", c)
	}
}

func TestErrors(t *testing.T) {
	cases := map[string]map[string]string{
		"PROXY_HOSTNAME is required":                           {"FLAREMAIL_API_URL": "https://a.example"},
		"FLAREMAIL_API_URL is required":                        {"PROXY_HOSTNAME": "mail.example.com"},
		"must be an http(s) URL":                               {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "ftp://x"},
		"must be a bare hostname":                              {"PROXY_HOSTNAME": "https://m.example", "FLAREMAIL_API_URL": "https://a.example"},
		"must be set together":                                 {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "https://a.example", "TLS_CERT_FILE": "c"},
		"every mail listener is turned off":                    {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "https://a.example", "IMAPS_ADDR": "off", "POP3S_ADDR": "off", "SMTPS_ADDR": "off", "SUBMISSION_ADDR": "off"},
		"LOG_LEVEL \"loud\" is not one of":                     {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "https://a.example", "LOG_LEVEL": "loud"},
		"MAX_CONNECTIONS \"lots\" must be a whole number":      {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "https://a.example", "MAX_CONNECTIONS": "lots"},
		"MAX_CONNECTIONS_PER_IP \"-1\" must be a whole number": {"PROXY_HOSTNAME": "m.example", "FLAREMAIL_API_URL": "https://a.example", "MAX_CONNECTIONS_PER_IP": "-1"},
	}
	for want, m := range cases {
		_, err := Load(env(m))
		if err == nil || !strings.Contains(err.Error(), want) {
			t.Errorf("want error containing %q, got %v", want, err)
		}
	}
}

func TestInsecureAPI(t *testing.T) {
	c := &Config{APIURL: "http://mailapi.example.com"}
	if !c.InsecureAPI() {
		t.Error("plain HTTP to a remote host should be flagged")
	}
}
