package imapbackend

import (
	"strconv"
	"strings"
	"unicode"

	"github.com/emersion/go-imap/v2"
)

func uitoa(n uint32) string { return strconv.FormatUint(uint64(n), 10) }

func hasFlag(flags []string, flag imap.Flag) bool {
	for _, f := range flags {
		if strings.EqualFold(f, string(flag)) {
			return true
		}
	}
	return false
}

// toIMAPFlags converts a message's flags from the API, dropping any that
// go-imap cannot write. Older Workers stored keywords with any characters;
// one that go-imap refuses would cut the response off mid-line and break
// FETCH for the whole folder.
func toIMAPFlags(flags []string) []imap.Flag {
	out := make([]imap.Flag, 0, len(flags))
	for _, f := range flags {
		if writableFlag(f) {
			out = append(out, imap.Flag(f))
		}
	}
	return out
}

// writableFlag is go-imap's isValidFlag (internal/imapwire/encoder.go): a
// backslash may only come first, and every other byte must be an ATOM-CHAR
// as IsAtomChar decides it, which refuses the bytes 0x80-0x9F as control
// characters. Message flags never include \*, which only PERMANENTFLAGS has.
func writableFlag(f string) bool {
	if f == "" {
		return false
	}
	for i := 0; i < len(f); i++ {
		ch := f[i]
		if ch == '\\' {
			if i != 0 {
				return false
			}
			continue
		}
		switch ch {
		case '(', ')', '{', ' ', '%', '*', '"', ']':
			return false
		}
		if unicode.IsControl(rune(ch)) {
			return false
		}
	}
	return true
}

// apiFlags converts flags for the API, dropping \Recent, which the API does
// not keep (and clients may not set).
func apiFlags(flags []imap.Flag) []string {
	out := make([]string, 0, len(flags))
	for _, f := range flags {
		if strings.EqualFold(string(f), `\Recent`) {
			continue
		}
		out = append(out, string(f))
	}
	return out
}

// mailboxFlags are the flags listed in FLAGS when a folder is selected.
var mailboxFlags = []imap.Flag{
	imap.FlagSeen, imap.FlagAnswered, imap.FlagFlagged, imap.FlagDeleted, imap.FlagDraft,
	imap.FlagForwarded, imap.FlagJunk, imap.FlagNotJunk, imap.FlagMDNSent, imap.FlagPhishing,
}

// permanentFlags are the flags a client can store; \* allows new keywords.
var permanentFlags = []imap.Flag{
	imap.FlagSeen, imap.FlagAnswered, imap.FlagFlagged, imap.FlagDeleted, imap.FlagDraft, imap.FlagWildcard,
}
