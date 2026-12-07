package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"

	"github.com/flaremail/flaremail/apps/proxy/internal/uidset"
)

// refreshBefore is how long before expiry a token is renewed.
const refreshBefore = 90 * time.Second

// maxSetLen keeps UID sets short enough for a URL.
const maxSetLen = 3000

// Session is one mail app connection's login: a token for one mailbox, and
// the address and app password to get a new token with. It is safe for
// concurrent use.
type Session struct {
	c        *Client
	address  string
	password string
	clientIP string
	protocol string

	mu      sync.Mutex
	token   string
	expires time.Time
	mailbox Mailbox
	addr    string
}

// Mailbox returns the mailbox this session opens.
func (s *Session) Mailbox() Mailbox {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.mailbox
}

// Address returns the normalized login address.
func (s *Session) Address() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.addr
}

// login gets a new token. Call with s.mu held, or before s is shared.
func (s *Session) login(ctx context.Context) error {
	res, err := s.c.createSession(ctx, sessionRequest{
		Address:  s.address,
		Password: s.password,
		ClientIP: s.clientIP,
		Protocol: s.protocol,
	})
	if err != nil {
		return err
	}
	if s.mailbox.ID != "" && res.Mailbox.ID != s.mailbox.ID {
		return &Error{Status: 401, Code: "unauthorized", Message: "the login now opens another mailbox"}
	}
	s.token = res.Token
	s.expires = time.UnixMilli(res.ExpiresAt)
	s.mailbox = res.Mailbox
	s.addr = res.Address
	return nil
}

// currentToken returns a token that is valid for at least `margin`.
func (s *Session) currentToken(ctx context.Context, margin time.Duration) (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if time.Until(s.expires) < margin {
		if err := s.login(ctx); err != nil {
			return "", err
		}
	}
	return s.token, nil
}

// renew gets a new token after the Worker refused `stale`.
func (s *Session) renew(ctx context.Context, stale string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token != stale {
		return nil // Another request already renewed it.
	}
	return s.login(ctx)
}

func (s *Session) mailboxPath(rest string) string {
	return "/v1/mailboxes/" + url.PathEscape(s.Mailbox().ID) + rest
}

type request struct {
	method string
	path   string
	query  url.Values
	// body can be sent again; stream cannot.
	body        []byte
	stream      io.Reader
	length      int64
	contentType string
	header      http.Header
}

// do sends a request and returns a 2xx response, or an *Error. A request
// with a replayable body is sent again once after a 401, with a new token.
func (s *Session) do(ctx context.Context, r *request) (*http.Response, error) {
	margin := refreshBefore
	if r.stream != nil {
		// A streamed body cannot be sent twice, so make sure the token lasts.
		margin = 5 * time.Minute
	}
	for attempt := 0; ; attempt++ {
		token, err := s.currentToken(ctx, margin)
		if err != nil {
			return nil, err
		}
		var body io.Reader
		switch {
		case r.stream != nil:
			body = r.stream
		case r.body != nil:
			body = bytes.NewReader(r.body)
		}
		req, err := http.NewRequestWithContext(ctx, r.method, s.c.url(r.path, r.query), body)
		if err != nil {
			return nil, err
		}
		if r.stream != nil {
			req.ContentLength = r.length
		}
		for k, v := range r.header {
			req.Header[k] = v
		}
		if r.contentType != "" {
			req.Header.Set("Content-Type", r.contentType)
		}
		req.Header.Set("Authorization", "Bearer "+token)
		req.Header.Set("User-Agent", UserAgent)
		res, err := s.c.http.Do(req)
		if err != nil {
			return nil, err
		}
		if res.StatusCode/100 == 2 {
			return res, nil
		}
		if res.StatusCode == http.StatusUnauthorized && attempt == 0 && r.stream == nil {
			res.Body.Close()
			if err := s.renew(ctx, token); err != nil {
				return nil, err
			}
			continue
		}
		return nil, errorFrom(res)
	}
}

// doJSON sends a JSON request (in may be nil) and decodes a JSON answer into
// out (which may be nil).
func (s *Session) doJSON(ctx context.Context, method, path string, query url.Values, in, out any) error {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	r := &request{method: method, path: path, query: query}
	if in != nil {
		data, err := json.Marshal(in)
		if err != nil {
			return err
		}
		r.body = data
		r.contentType = "application/json"
	}
	res, err := s.do(ctx, r)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if out == nil {
		_, _ = io.Copy(io.Discard, res.Body)
		return nil
	}
	if err := json.NewDecoder(res.Body).Decode(out); err != nil {
		return fmt.Errorf("decoding %s %s: %w", method, path, err)
	}
	return nil
}

// ---------------------------------------------------------------- folders

// FolderRef formats a folder ID for a path.
func FolderRef(id int64) string { return strconv.FormatInt(id, 10) }

func (s *Session) ListFolders(ctx context.Context) ([]Folder, error) {
	var page Page[Folder]
	if err := s.doJSON(ctx, http.MethodGet, s.mailboxPath("/folders"), nil, nil, &page); err != nil {
		return nil, err
	}
	return page.Items, nil
}

// GetFolder reads one folder by ID or role.
func (s *Session) GetFolder(ctx context.Context, ref string) (*Folder, error) {
	var f Folder
	err := s.doJSON(ctx, http.MethodGet, s.mailboxPath("/folders/"+url.PathEscape(ref)), nil, nil, &f)
	return &f, err
}

func (s *Session) CreateFolder(ctx context.Context, name string) (*Folder, error) {
	var f Folder
	err := s.doJSON(ctx, http.MethodPost, s.mailboxPath("/folders"), nil, map[string]string{"name": name}, &f)
	return &f, err
}

// RenameFolder gives a folder a new full name.
func (s *Session) RenameFolder(ctx context.Context, ref, name string) (*Folder, error) {
	var f Folder
	err := s.doJSON(ctx, http.MethodPatch, s.mailboxPath("/folders/"+url.PathEscape(ref)), nil, map[string]any{"name": name}, &f)
	return &f, err
}

func (s *Session) SetSubscribed(ctx context.Context, ref string, subscribed bool) error {
	return s.doJSON(ctx, http.MethodPatch, s.mailboxPath("/folders/"+url.PathEscape(ref)), nil, map[string]any{"subscribed": subscribed}, nil)
}

func (s *Session) DeleteFolder(ctx context.Context, ref string) error {
	return s.doJSON(ctx, http.MethodDelete, s.mailboxPath("/folders/"+url.PathEscape(ref)), nil, nil, nil)
}

// FolderUIDs reads a folder's counters and its full UID list.
func (s *Session) FolderUIDs(ctx context.Context, ref string) (*FolderUIDs, error) {
	var out FolderUIDs
	err := s.doJSON(ctx, http.MethodGet, s.mailboxPath("/folders/"+url.PathEscape(ref)+"/uids"), nil, nil, &out)
	return &out, err
}

// ---------------------------------------------------------------- messages

// FetchEach reads the index entries for a UID set, page by page, in
// ascending UID order, and calls fn for each page.
func (s *Session) FetchEach(ctx context.Context, q FetchQuery, fn func([]Message) error) error {
	ranges, err := uidset.Parse(q.UIDs)
	if err != nil {
		return err
	}
	for _, set := range uidset.Chunks(ranges, maxSetLen) {
		cursor := ""
		for {
			query := url.Values{"folder": {q.Folder}, "uids": {set}}
			if len(q.Fields) > 0 {
				query.Set("fields", strings.Join(q.Fields, ","))
			}
			if q.ChangedSince > 0 {
				query.Set("changed_since", strconv.FormatInt(q.ChangedSince, 10))
			}
			if q.Limit > 0 {
				query.Set("limit", strconv.Itoa(q.Limit))
			}
			if cursor != "" {
				query.Set("cursor", cursor)
			}
			var page Page[Message]
			if err := s.doJSON(ctx, http.MethodGet, s.mailboxPath("/messages"), query, nil, &page); err != nil {
				return err
			}
			if err := fn(page.Items); err != nil {
				return err
			}
			if page.NextCursor == nil || *page.NextCursor == "" || len(page.Items) == 0 {
				break
			}
			cursor = *page.NextCursor
		}
	}
	return nil
}

// SearchEach runs a full-text search in a folder and calls fn for each page
// of results.
func (s *Session) SearchEach(ctx context.Context, q, folder string, fn func([]Message) error) error {
	cursor := ""
	for {
		query := url.Values{"q": {q}, "limit": {"500"}}
		if folder != "" {
			query.Set("folder", folder)
		}
		if cursor != "" {
			query.Set("cursor", cursor)
		}
		var page Page[Message]
		if err := s.doJSON(ctx, http.MethodGet, s.mailboxPath("/messages"), query, nil, &page); err != nil {
			return err
		}
		if err := fn(page.Items); err != nil {
			return err
		}
		if page.NextCursor == nil || *page.NextCursor == "" || len(page.Items) == 0 {
			return nil
		}
		cursor = *page.NextCursor
	}
}

func (s *Session) Batch(ctx context.Context, req BatchRequest) (*BatchResult, error) {
	var out BatchResult
	err := s.doJSON(ctx, http.MethodPost, s.mailboxPath("/messages/batch"), nil, req, &out)
	return &out, err
}

// Raw streams bytes [start, end) of a raw message; end < 0 means to the end.
// The caller must close the reader.
func (s *Session) Raw(ctx context.Context, id string, start, end int64) (io.ReadCloser, error) {
	if end >= 0 && end <= start {
		return io.NopCloser(strings.NewReader("")), nil
	}
	r := &request{method: http.MethodGet, path: s.mailboxPath("/messages/" + url.PathEscape(id) + "/raw")}
	ranged := start > 0 || end >= 0
	if ranged {
		spec := fmt.Sprintf("bytes=%d-", start)
		if end >= 0 {
			spec += strconv.FormatInt(end-1, 10)
		}
		r.header = http.Header{"Range": {spec}}
	}
	res, err := s.do(ctx, r)
	if err != nil {
		return nil, err
	}
	if !ranged || res.StatusCode == http.StatusPartialContent {
		return res.Body, nil
	}
	// The Worker ignored the range: skip to it.
	if _, err := io.CopyN(io.Discard, res.Body, start); err != nil {
		res.Body.Close()
		return nil, fmt.Errorf("reading raw message: %w", err)
	}
	if end < 0 {
		return res.Body, nil
	}
	return struct {
		io.Reader
		io.Closer
	}{io.LimitReader(res.Body, end-start), res.Body}, nil
}

// Append stores a raw message of `size` bytes in a folder.
func (s *Session) Append(ctx context.Context, folder string, flags []string, receivedAt time.Time, body io.Reader, size int64) (*AppendResult, error) {
	query := url.Values{"folder": {folder}}
	if len(flags) > 0 {
		query.Set("flags", strings.Join(flags, ","))
	}
	if !receivedAt.IsZero() {
		query.Set("received_at", strconv.FormatInt(receivedAt.UnixMilli(), 10))
	}
	ctx, cancel := context.WithTimeout(ctx, 10*time.Minute)
	defer cancel()
	res, err := s.do(ctx, &request{
		method:      http.MethodPost,
		path:        s.mailboxPath("/messages"),
		query:       query,
		stream:      body,
		length:      size,
		contentType: "message/rfc822",
	})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var out AppendResult
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decoding append result: %w", err)
	}
	return &out, nil
}

// Send sends a raw message to recipients. idempotencyKey makes a retried
// request send only once.
func (s *Session) Send(ctx context.Context, raw []byte, recipients []string, idempotencyKey string) (*SendResult, error) {
	// Mail apps save their own copy to Sent over IMAP.
	query := url.Values{"rcpt": recipients, "save_copy": {"false"}}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	r := &request{
		method:      http.MethodPost,
		path:        s.mailboxPath("/send"),
		query:       query,
		body:        raw,
		contentType: "message/rfc822",
	}
	if idempotencyKey != "" {
		r.header = http.Header{"Idempotency-Key": {idempotencyKey}}
	}
	res, err := s.do(ctx, r)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	var out SendResult
	if err := json.NewDecoder(res.Body).Decode(&out); err != nil {
		return nil, fmt.Errorf("decoding send result: %w", err)
	}
	return &out, nil
}

// DialEvents opens the mailbox's live-updates WebSocket.
func (s *Session) DialEvents(ctx context.Context) (*websocket.Conn, error) {
	for attempt := 0; ; attempt++ {
		token, err := s.currentToken(ctx, refreshBefore)
		if err != nil {
			return nil, err
		}
		header := http.Header{"Authorization": {"Bearer " + token}, "User-Agent": {UserAgent}}
		conn, res, err := websocket.Dial(ctx, s.c.url(s.mailboxPath("/events"), nil), &websocket.DialOptions{
			HTTPClient: s.c.ws,
			HTTPHeader: header,
		})
		if err == nil {
			return conn, nil
		}
		if res != nil && res.StatusCode == http.StatusUnauthorized && attempt == 0 {
			if err := s.renew(ctx, token); err != nil {
				return nil, err
			}
			continue
		}
		if res != nil && res.StatusCode/100 != 1 && res.StatusCode != 0 {
			return nil, &Error{Status: res.StatusCode, Code: statusCode(res.StatusCode), Message: "WebSocket refused"}
		}
		return nil, err
	}
}

// IsUnauthorized reports whether err means the login is no longer valid.
func IsUnauthorized(err error) bool {
	var apiErr *Error
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusUnauthorized
}
