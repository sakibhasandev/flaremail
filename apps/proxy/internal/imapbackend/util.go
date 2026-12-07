package imapbackend

import (
	"strconv"
	"strings"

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

func toIMAPFlags(flags []string) []imap.Flag {
	out := make([]imap.Flag, len(flags))
	for i, f := range flags {
		out[i] = imap.Flag(f)
	}
	return out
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
