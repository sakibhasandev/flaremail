package smtpbackend

import (
	"errors"
	"fmt"

	"github.com/emersion/go-smtp"

	"github.com/flaremail/flaremail/apps/proxy/internal/api"
)

// sendError maps an error from the send endpoint to an SMTP reply. 4xx
// replies make the mail app try again later; 5xx replies bounce.
func sendError(err error) *smtp.SMTPError {
	var apiErr *api.Error
	if !errors.As(err, &apiErr) {
		return &smtp.SMTPError{Code: 451, EnhancedCode: smtp.EnhancedCode{4, 4, 1}, Message: "The mail service is unavailable, try again later"}
	}
	reply := func(code int, enh smtp.EnhancedCode, text string) *smtp.SMTPError {
		if apiErr.Message != "" {
			text = fmt.Sprintf("%s: %s", text, apiErr.Message)
		}
		return &smtp.SMTPError{Code: code, EnhancedCode: enh, Message: text}
	}
	switch apiErr.Code {
	case api.CodeIntercepted:
		// Something in front of the Worker refused, not the Worker: the
		// message was not looked at, so the app should try again later.
		return &smtp.SMTPError{Code: 451, EnhancedCode: smtp.EnhancedCode{4, 4, 1}, Message: "The mail service is unavailable, try again later"}
	case "rate_limited":
		return reply(451, smtp.EnhancedCode{4, 7, 0}, "Sending rate limit reached, try again later")
	case "send_limit_reached":
		return reply(452, smtp.EnhancedCode{4, 5, 3}, "Daily sending limit reached")
	case "cloudflare_limit_reached":
		return reply(452, smtp.EnhancedCode{4, 3, 1}, "The account's sending quota is used up")
	case "recipient_suppressed":
		return reply(550, smtp.EnhancedCode{5, 1, 1}, "Recipient is on the suppression list")
	case "sender_not_allowed":
		return reply(550, smtp.EnhancedCode{5, 7, 1}, "Sender not allowed")
	case "payload_too_large":
		return reply(552, smtp.EnhancedCode{5, 3, 4}, "Message too large")
	case "bad_request":
		return reply(554, smtp.EnhancedCode{5, 6, 0}, "Message refused")
	case "forbidden":
		return reply(550, smtp.EnhancedCode{5, 7, 1}, "Not allowed")
	case "unauthorized":
		return reply(535, smtp.EnhancedCode{5, 7, 8}, "Login no longer valid")
	case "not_found":
		return reply(550, smtp.EnhancedCode{5, 1, 0}, "Mailbox not found")
	case "conflict":
		return reply(451, smtp.EnhancedCode{4, 3, 0}, "The message is already being sent, try again later")
	case "not_configured":
		return reply(451, smtp.EnhancedCode{4, 3, 5}, "Sending is not set up")
	case "mailbox_full":
		return reply(452, smtp.EnhancedCode{4, 2, 2}, "Mailbox full")
	case "sending_failed", "cloudflare_api_error", "internal":
		return reply(451, smtp.EnhancedCode{4, 3, 0}, "Sending failed, try again later")
	}
	if apiErr.Status >= 500 {
		return reply(451, smtp.EnhancedCode{4, 3, 0}, "Sending failed, try again later")
	}
	return reply(554, smtp.EnhancedCode{5, 0, 0}, "Message refused")
}
