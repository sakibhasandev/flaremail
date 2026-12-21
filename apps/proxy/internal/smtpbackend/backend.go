// Package smtpbackend serves SMTP submission (ports 465 and 587): it
// authenticates with an app password and hands each message to the Worker's
// send endpoint.
package smtpbackend

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-sasl"
	"github.com/emersion/go-smtp"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

const (
	// MaxRecipients and MaxMessageBytes are the Worker's limits.
	MaxRecipients   = 50
	MaxMessageBytes = 25 * 1024 * 1024
)

// Backend creates SMTP sessions that send through the API.
type Backend struct {
	API *api.Client
	Log *slog.Logger
}

// readTimeout is how long the server waits for the next command, and for the
// next bytes of a message: go-smtp sets the deadline once per command line,
// so Data moves it on as the message arrives (see idleReader).
var readTimeout = 10 * time.Minute

// failedLoginDelay slows down each failed login.
var failedLoginDelay = time.Second

// NewServer returns a submission server. tlsConfig enables STARTTLS on plain
// listeners; AUTH is offered only once the connection is encrypted.
func (b *Backend) NewServer(hostname string, tlsConfig *tls.Config) *smtp.Server {
	s := smtp.NewServer(b)
	s.Domain = hostname
	s.TLSConfig = tlsConfig
	s.MaxRecipients = MaxRecipients
	s.MaxMessageBytes = MaxMessageBytes
	s.AllowInsecureAuth = false
	s.ReadTimeout = readTimeout
	s.WriteTimeout = time.Minute
	s.ErrorLog = slog.NewLogLogger(b.Log.Handler(), slog.LevelWarn)
	return s
}

func (b *Backend) NewSession(c *smtp.Conn) (smtp.Session, error) {
	ip := ""
	if nc := c.Conn(); nc != nil {
		ip = remoteIP(nc.RemoteAddr())
	}
	return &session{b: b, conn: c, ip: ip, log: b.Log.With("proto", "smtp", "ip", ip)}, nil
}

func remoteIP(addr net.Addr) string {
	if tcp, ok := addr.(*net.TCPAddr); ok {
		return tcp.IP.String()
	}
	if addr == nil {
		return ""
	}
	host, _, err := net.SplitHostPort(addr.String())
	if err != nil {
		return addr.String()
	}
	return host
}

type session struct {
	b    *Backend
	conn *smtp.Conn
	ip   string
	log  *slog.Logger
	api  *api.Session
	from string
	rcpt []string
}

var _ smtp.AuthSession = (*session)(nil)

func (s *session) AuthMechanisms() []string { return []string{sasl.Plain, sasl.Login} }

func (s *session) Auth(mech string) (sasl.Server, error) {
	switch strings.ToUpper(mech) {
	case sasl.Plain:
		return sasl.NewPlainServer(func(identity, username, password string) error {
			if identity != "" && identity != username {
				return smtp.ErrAuthFailed
			}
			return s.login(username, password)
		}), nil
	case sasl.Login:
		return newLoginServer(s.login), nil
	}
	return nil, smtp.ErrAuthUnknownMechanism
}

func (s *session) login(username, password string) error {
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	sess, err := s.b.API.Login(ctx, username, password, s.ip, "smtp")
	if err != nil {
		if status, ok := api.Intercepted(err); ok {
			s.log.Error("login refused in front of the API: check the WAF and IP access rules of the API's hostname", "address", username, "status", status, "err", err)
			return &smtp.SMTPError{Code: 454, EnhancedCode: smtp.EnhancedCode{4, 7, 0}, Message: "The mail service is unavailable, try again later"}
		}
		switch api.Code(err) {
		case "unauthorized", "bad_request", "forbidden":
			s.log.Info("login failed", "address", username)
			time.Sleep(failedLoginDelay)
			return smtp.ErrAuthFailed
		case "rate_limited":
			s.log.Warn("login throttled", "address", username)
			return &smtp.SMTPError{Code: 454, EnhancedCode: smtp.EnhancedCode{4, 7, 0}, Message: "Too many failed logins, try again later"}
		}
		s.log.Error("login error", "address", username, "err", err)
		return &smtp.SMTPError{Code: 454, EnhancedCode: smtp.EnhancedCode{4, 7, 0}, Message: "The mail service is unavailable, try again later"}
	}
	s.api = sess
	s.log = s.log.With("address", sess.Address())
	s.log.Info("login")
	return nil
}

// Mail accepts the envelope sender as given: the Worker checks the From
// header against the mailbox's addresses.
func (s *session) Mail(from string, opts *smtp.MailOptions) error {
	if s.api == nil {
		return smtp.ErrAuthRequired
	}
	s.from = from
	return nil
}

func (s *session) Rcpt(to string, opts *smtp.RcptOptions) error {
	if s.api == nil {
		return smtp.ErrAuthRequired
	}
	if !strings.Contains(to, "@") {
		return &smtp.SMTPError{Code: 501, EnhancedCode: smtp.EnhancedCode{5, 1, 3}, Message: "Recipients must be full email addresses"}
	}
	for _, r := range s.rcpt {
		if strings.EqualFold(r, to) {
			return nil
		}
	}
	if len(s.rcpt) >= MaxRecipients {
		return &smtp.SMTPError{Code: 452, EnhancedCode: smtp.EnhancedCode{4, 5, 3}, Message: "At most 50 recipients per message"}
	}
	s.rcpt = append(s.rcpt, to)
	return nil
}

func (s *session) Data(r io.Reader) error {
	if s.api == nil {
		return smtp.ErrAuthRequired
	}
	var nc net.Conn
	if s.conn != nil {
		nc = s.conn.Conn()
	}
	if nc != nil {
		r = idleReader{r: r, conn: nc, timeout: readTimeout}
	}
	raw, err := io.ReadAll(io.LimitReader(r, MaxMessageBytes+1))
	if err != nil {
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) {
			return smtpErr
		}
		var netErr net.Error
		if nc != nil && errors.As(err, &netErr) && netErr.Timeout() {
			// The rest of the message may still arrive, and go-smtp would
			// read it as commands: end the connection instead.
			s.log.Warn("message upload stalled, closing the connection", "bytes", len(raw), "idle", readTimeout)
			_ = nc.Close()
			return &smtp.SMTPError{Code: 421, EnhancedCode: smtp.EnhancedCode{4, 4, 2}, Message: "No data for too long, closing the connection"}
		}
		return err
	}
	if len(raw) > MaxMessageBytes {
		return smtp.ErrDataTooLarge
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	res, err := s.api.Send(ctx, raw, s.rcpt, idempotencyKey(s.rcpt, raw))
	if err != nil {
		mapped := sendError(err)
		if status, ok := api.Intercepted(err); ok {
			s.log.Error("send refused in front of the API: check the WAF and IP access rules of the API's hostname", "status", status, "err", err, "smtp", mapped.Code)
		} else {
			s.log.Warn("send refused", "code", api.Code(err), "smtp", mapped.Code, "recipients", len(s.rcpt))
		}
		return mapped
	}
	s.log.Info("sent", "outbound_id", res.OutboundID, "recipients", len(s.rcpt), "dropped", len(res.Dropped), "bytes", len(raw))
	return nil
}

// idleReader moves the connection's read deadline on before each read of a
// message, so that readTimeout limits a pause in the upload rather than how
// long the whole upload takes.
type idleReader struct {
	r       io.Reader
	conn    net.Conn
	timeout time.Duration
}

func (r idleReader) Read(p []byte) (int, error) {
	_ = r.conn.SetReadDeadline(time.Now().Add(r.timeout))
	return r.r.Read(p)
}

// idempotencyKey names a message for the Worker, which sends once per key and
// mailbox and answers a repeat with the first send's result.
//
// A mail app that lost the final reply (or whose send was cut off by a proxy
// restart) sends the same message again: the same bytes to the same
// recipients. When the message has a Message-ID, which names one message, the
// key is a hash of both, so the Worker recognises the repeat. Without one a
// repeat cannot be told from a script sending identical messages on purpose,
// so each send gets its own key, which still keeps the retry after a token
// renewal from sending twice.
func idempotencyKey(recipients []string, raw []byte) string {
	if !hasMessageID(raw) {
		key := make([]byte, 16)
		_, _ = rand.Read(key)
		return "smtp-" + hex.EncodeToString(key)
	}
	rcpt := make([]string, len(recipients))
	for i, r := range recipients {
		rcpt[i] = strings.ToLower(r)
	}
	slices.Sort(rcpt)
	h := sha256.New()
	for _, r := range rcpt {
		// Addresses hold no line breaks, so an empty line ends the list.
		h.Write([]byte(r + "\n"))
	}
	h.Write([]byte("\n"))
	h.Write(raw)
	return "smtp-" + hex.EncodeToString(h.Sum(nil))
}

// hasMessageID reports whether the message's header has a Message-ID field
// with a value.
func hasMessageID(raw []byte) bool {
	const name = "message-id:"
	for len(raw) > 0 {
		line := raw
		if i := bytes.IndexByte(raw, '\n'); i >= 0 {
			line, raw = raw[:i], raw[i+1:]
		} else {
			raw = nil
		}
		line = bytes.TrimSuffix(line, []byte("\r"))
		if len(line) == 0 {
			return false // The end of the header.
		}
		if len(line) > len(name) && bytes.EqualFold(line[:len(name)], []byte(name)) {
			if len(bytes.TrimSpace(line[len(name):])) > 0 {
				return true
			}
		}
	}
	return false
}

func (s *session) Reset() {
	s.from = ""
	s.rcpt = nil
}

func (s *session) Logout() error { return nil }
