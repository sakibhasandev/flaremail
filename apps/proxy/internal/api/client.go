// Package api is a client for the flaremail Worker's HTTP API.
//
// The proxy holds no credentials of its own. A Session exchanges the mail
// app's address and app password for a short-lived token, keeps both in
// memory for the life of one connection, and logs in again before the token
// expires or when the Worker answers 401.
package api

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"
)

// UserAgent is sent with every request.
var UserAgent = "flaremail-proxy/0.1"

// Error is an error answer from the Worker: {"error":{"code","message"}}.
type Error struct {
	Status  int
	Code    string
	Message string
}

func (e *Error) Error() string {
	return fmt.Sprintf("flaremail API: %d %s: %s", e.Status, e.Code, e.Message)
}

// Code returns the API error code of err, or "" when err is not an API error
// (for example a network failure).
func Code(err error) string {
	var apiErr *Error
	if errors.As(err, &apiErr) {
		return apiErr.Code
	}
	return ""
}

// CodeIntercepted is the code of a 4xx answer without the API's JSON error
// body. The Worker always sends that body, so such an answer comes from
// something in front of it, such as a Cloudflare WAF or IP access rule that
// blocks the proxy's address. It says nothing about the request itself: treat
// it as the service being unavailable, never as a wrong password.
const CodeIntercepted = "intercepted"

// Intercepted reports whether err is an answer that did not come from the
// Worker (see CodeIntercepted), and its HTTP status.
func Intercepted(err error) (status int, ok bool) {
	var apiErr *Error
	if errors.As(err, &apiErr) && apiErr.Code == CodeIntercepted {
		return apiErr.Status, true
	}
	return 0, false
}

// Client talks to one flaremail deployment. It is safe for concurrent use and
// reuses HTTP connections.
type Client struct {
	base *url.URL
	http *http.Client
	// ws is used for WebSocket handshakes, which need HTTP/1.1.
	ws *http.Client
}

// NewClient returns a client for the API at baseURL, such as
// https://mailapi.example.com.
func NewClient(baseURL string) (*Client, error) {
	u, err := url.Parse(strings.TrimRight(baseURL, "/"))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, fmt.Errorf("invalid API URL %q: want http(s)://host", baseURL)
	}
	u.Path = strings.TrimSuffix(u.Path, "/v1")
	dialer := &net.Dialer{Timeout: 15 * time.Second, KeepAlive: 30 * time.Second}
	transport := &http.Transport{
		Proxy:                 http.ProxyFromEnvironment,
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          256,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   15 * time.Second,
		ResponseHeaderTimeout: 2 * time.Minute,
		ExpectContinueTimeout: time.Second,
	}
	wsTransport := &http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		DialContext:         dialer.DialContext,
		TLSHandshakeTimeout: 15 * time.Second,
		// An empty map turns HTTP/2 off: WebSocket upgrades need HTTP/1.1.
		TLSNextProto: map[string]func(string, *tls.Conn) http.RoundTripper{},
	}
	return &Client{
		base: u,
		http: &http.Client{Transport: transport},
		ws:   &http.Client{Transport: wsTransport},
	}, nil
}

// BaseURL returns the API's base URL.
func (c *Client) BaseURL() string { return c.base.String() }

func (c *Client) url(path string, query url.Values) string {
	u := *c.base
	u.Path = c.base.Path + path
	if len(query) > 0 {
		u.RawQuery = query.Encode()
	}
	return u.String()
}

// errorFrom reads an error answer and closes its body.
func errorFrom(res *http.Response) error {
	e := &Error{Status: res.StatusCode}
	var data []byte
	if res.Body != nil {
		defer res.Body.Close()
		data, _ = io.ReadAll(io.LimitReader(res.Body, 64*1024))
	}
	var body struct {
		Error struct {
			Code    string `json:"code"`
			Message string `json:"message"`
		} `json:"error"`
	}
	if json.Unmarshal(data, &body) == nil && body.Error.Code != "" {
		e.Code = body.Error.Code
		e.Message = body.Error.Message
		return e
	}
	e.Code = statusCode(res.StatusCode)
	e.Message = http.StatusText(res.StatusCode)
	if e.Code == CodeIntercepted {
		e.Message = "answered by something in front of the Worker"
		if text := http.StatusText(res.StatusCode); text != "" {
			e.Message = text + ", " + e.Message
		}
		if ray := res.Header.Get("Cf-Ray"); ray != "" {
			// Finds the event under Security, Events in the Cloudflare dashboard.
			e.Message += " (Cloudflare Ray ID " + ray + ")"
		}
	}
	return e
}

// statusCode gives an API error code to an answer without the API's JSON
// error body, which the Worker always sends: the answer comes from something
// in front of it. Only a size limit (413), a rate limit (429) and a server
// error (5xx) mean the same there; any other refusal (a WAF or IP rule, an
// access policy, a wrong address) is CodeIntercepted.
func statusCode(status int) string {
	switch {
	case status == 413:
		return "payload_too_large"
	case status == 429:
		return "rate_limited"
	case status >= 500:
		return "internal"
	default:
		return CodeIntercepted
	}
}

// Login exchanges an address and app password for a session. protocol is
// "imap", "pop3" or "smtp"; clientIP is the mail app's IP address, which the
// Worker uses to throttle failed logins.
func (c *Client) Login(ctx context.Context, address, password, clientIP, protocol string) (*Session, error) {
	s := &Session{c: c, address: address, password: password, clientIP: clientIP, protocol: protocol}
	if err := s.login(ctx); err != nil {
		return nil, err
	}
	return s, nil
}

func (c *Client) createSession(ctx context.Context, req sessionRequest) (*SessionResponse, error) {
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, c.url("/v1/sessions", nil), bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("User-Agent", UserAgent)
	res, err := c.http.Do(httpReq)
	if err != nil {
		return nil, err
	}
	if res.StatusCode/100 != 2 {
		return nil, errorFrom(res)
	}
	defer res.Body.Close()
	var out SessionResponse
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decoding session: %w", err)
	}
	if out.Token == "" || out.Mailbox.ID == "" {
		return nil, errors.New("decoding session: missing token or mailbox")
	}
	return &out, nil
}
