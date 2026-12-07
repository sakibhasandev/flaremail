// Package smtpbackend serves SMTP submission (ports 465 and 587): it
// authenticates with an app password and hands each message to the Worker's
// send endpoint.
package smtpbackend

import (
	"context"
	"crypto/rand"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"io"
	"log/slog"
	"net"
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

// NewServer returns a submission server. tlsConfig enables STARTTLS on plain
// listeners; AUTH is offered only once the connection is encrypted.
func (b *Backend) NewServer(hostname string, tlsConfig *tls.Config) *smtp.Server {
	s := smtp.NewServer(b)
	s.Domain = hostname
	s.TLSConfig = tlsConfig
	s.MaxRecipients = MaxRecipients
	s.MaxMessageBytes = MaxMessageBytes
	s.AllowInsecureAuth = false
	s.ReadTimeout = 10 * time.Minute
	s.WriteTimeout = time.Minute
	s.ErrorLog = slog.NewLogLogger(b.Log.Handler(), slog.LevelWarn)
	return s
}

func (b *Backend) NewSession(c *smtp.Conn) (smtp.Session, error) {
	ip := ""
	if nc := c.Conn(); nc != nil {
		ip = remoteIP(nc.RemoteAddr())
	}
	return &session{b: b, ip: ip, log: b.Log.With("proto", "smtp", "ip", ip)}, nil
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
		switch api.Code(err) {
		case "unauthorized", "bad_request", "forbidden":
			s.log.Info("login failed", "address", username)
			time.Sleep(time.Second)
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
	raw, err := io.ReadAll(io.LimitReader(r, MaxMessageBytes+1))
	if err != nil {
		var smtpErr *smtp.SMTPError
		if errors.As(err, &smtpErr) {
			return smtpErr
		}
		return err
	}
	if len(raw) > MaxMessageBytes {
		return smtp.ErrDataTooLarge
	}
	// One key per message, so the retry after a token renewal cannot send
	// twice.
	key := make([]byte, 16)
	_, _ = rand.Read(key)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	res, err := s.api.Send(ctx, raw, s.rcpt, "smtp-"+hex.EncodeToString(key))
	if err != nil {
		mapped := sendError(err)
		s.log.Warn("send refused", "code", api.Code(err), "smtp", mapped.Code, "recipients", len(s.rcpt))
		return mapped
	}
	s.log.Info("sent", "outbound_id", res.OutboundID, "recipients", len(s.rcpt), "dropped", len(res.Dropped), "bytes", len(raw))
	return nil
}

func (s *session) Reset() {
	s.from = ""
	s.rcpt = nil
}

func (s *session) Logout() error { return nil }
