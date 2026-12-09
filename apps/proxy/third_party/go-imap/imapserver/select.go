package imapserver

import (
	"fmt"
	"strings"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/internal/imapwire"
)

func (c *Conn) handleSelect(tag string, dec *imapwire.Decoder, readOnly bool) error {
	var mailbox string
	if !dec.ExpectSP() || !dec.ExpectMailbox(&mailbox) {
		return dec.Err()
	}
	options := imap.SelectOptions{ReadOnly: readOnly}
	if dec.SP() {
		if err := c.readSelectParams(dec, &options); err != nil {
			return err
		}
	}
	if !dec.ExpectCRLF() {
		return dec.Err()
	}

	if err := c.checkState(imap.ConnStateAuthenticated); err != nil {
		return err
	}
	if options.QResync != nil && !c.qresyncEnabled() {
		// RFC 7162 section 3.2.5.
		return newClientBugError("QRESYNC needs ENABLE QRESYNC first")
	}

	if c.state == imap.ConnStateSelected {
		if err := c.session.Unselect(); err != nil {
			return err
		}
		c.state = imap.ConnStateAuthenticated
		c.noModSeq = false
		err := c.writeStatusResp("", &imap.StatusResponse{
			Type: imap.StatusResponseTypeOK,
			Code: imap.ResponseCodeClosed,
			Text: "Previous mailbox is now closed",
		})
		if err != nil {
			return err
		}
	}

	if options.CondStore {
		// The HIGHESTMODSEQ follows with the mailbox's other data.
		if err := c.enableCondStore(false); err != nil {
			return err
		}
	}

	data, err := c.session.Select(mailbox, &options)
	if err != nil {
		return err
	}

	if err := c.writeExists(data.NumMessages); err != nil {
		return err
	}
	if !c.enabled.Has(imap.CapIMAP4rev2) && c.server.options.caps().Has(imap.CapIMAP4rev1) {
		if err := c.writeObsoleteRecent(data.NumRecent); err != nil {
			return err
		}
		if data.FirstUnseenSeqNum != 0 {
			if err := c.writeObsoleteUnseen(data.FirstUnseenSeqNum); err != nil {
				return err
			}
		}
	}
	if err := c.writeUIDValidity(data.UIDValidity); err != nil {
		return err
	}
	if err := c.writeUIDNext(data.UIDNext); err != nil {
		return err
	}
	if err := c.writeFlags(data.Flags); err != nil {
		return err
	}
	if err := c.writePermanentFlags(data.PermanentFlags); err != nil {
		return err
	}
	if data.List != nil {
		if err := c.writeList(data.List); err != nil {
			return err
		}
	}
	if c.condStoreEnabled() {
		// RFC 7162 section 3.1.2.
		if data.HighestModSeq > 0 {
			err = c.writeHighestModSeq(data.HighestModSeq)
		} else {
			err = c.writeNoModSeq()
		}
		if err != nil {
			return err
		}
	}

	c.state = imap.ConnStateSelected
	c.readOnly = readOnly || data.ReadOnly
	c.noModSeq = data.HighestModSeq == 0
	// TODO: forbid write commands in read-only mode

	if q := options.QResync; q != nil && !c.noModSeq && q.UIDValidity == data.UIDValidity {
		if err := c.quickResync(q, data); err != nil {
			// A failed SELECT leaves no mailbox selected.
			_ = c.session.Unselect()
			c.state = imap.ConnStateAuthenticated
			c.noModSeq = false
			return err
		}
	}

	var (
		cmdName string
		code    imap.ResponseCode
	)
	if readOnly {
		cmdName = "EXAMINE"
		code = "READ-ONLY"
	} else {
		cmdName = "SELECT"
		if data.ReadOnly {
			code = "READ-ONLY"
		} else {
			code = "READ-WRITE"
		}
	}
	return c.writeStatusResp(tag, &imap.StatusResponse{
		Type: imap.StatusResponseTypeOK,
		Code: code,
		Text: fmt.Sprintf("%v completed", cmdName),
	})
}

func (c *Conn) handleUnselect(dec *imapwire.Decoder, expunge bool) error {
	if !dec.ExpectCRLF() {
		return dec.Err()
	}

	if err := c.checkState(imap.ConnStateSelected); err != nil {
		return err
	}

	if expunge && !c.readOnly {
		w := &ExpungeWriter{}
		if err := c.session.Expunge(w, nil); err != nil {
			return err
		}
	}

	if err := c.session.Unselect(); err != nil {
		return err
	}

	c.state = imap.ConnStateAuthenticated
	c.noModSeq = false
	return nil
}

// readSelectParams reads the CONDSTORE and QRESYNC parameters of SELECT and
// EXAMINE (RFC 7162 sections 3.1.8 and 3.2.5).
func (c *Conn) readSelectParams(dec *imapwire.Decoder, options *imap.SelectOptions) error {
	available := c.server.options.caps()
	return dec.ExpectList(func() error {
		var name string
		if !dec.ExpectAtom(&name) {
			return dec.Err()
		}
		switch name = strings.ToUpper(name); {
		case name == "CONDSTORE" && available.Has(imap.CapCondStore):
			options.CondStore = true
		case name == "QRESYNC" && available.Has(imap.CapQResync):
			q, err := readQResyncParam(dec)
			if err != nil {
				return err
			}
			options.QResync = q
		default:
			return newClientBugError("Unknown SELECT parameter")
		}
		return nil
	})
}

// readQResyncParam reads
// SP "(" uidvalidity SP mod-sequence-value [SP known-uids] [SP seq-match-data] ")".
func readQResyncParam(dec *imapwire.Decoder) (*imap.SelectQResync, error) {
	var q imap.SelectQResync
	if !dec.ExpectSP() || !dec.ExpectSpecial('(') || !dec.ExpectNumber(&q.UIDValidity) || !dec.ExpectSP() || !dec.ExpectModSeq(&q.ModSeq) {
		return nil, dec.Err()
	}
	if dec.SP() {
		seqMatch := dec.Special('(')
		if !seqMatch {
			if !dec.ExpectUIDSet(&q.KnownUIDs) {
				return nil, dec.Err()
			}
			if dec.SP() {
				if !dec.ExpectSpecial('(') {
					return nil, dec.Err()
				}
				seqMatch = true
			}
		}
		if seqMatch {
			var seqNums imap.NumSet
			var m imap.SelectQResyncSeqMatch
			if !dec.ExpectNumSet(imapwire.NumKindSeq, &seqNums) || !dec.ExpectSP() || !dec.ExpectUIDSet(&m.UIDs) || !dec.ExpectSpecial(')') {
				return nil, dec.Err()
			}
			m.SeqNums = seqNums.(imap.SeqSet)
			q.SeqMatch = &m
		}
	}
	if !dec.ExpectSpecial(')') {
		return nil, dec.Err()
	}
	return &q, nil
}

// quickResync reports what changed since the client's last synchronization
// after SELECT or EXAMINE with QRESYNC: the result is that of
// UID FETCH <known-uids> (FLAGS) (CHANGEDSINCE <mod-sequence> VANISHED)
// (RFC 7162 section 3.2.5.1).
func (c *Conn) quickResync(q *imap.SelectQResync, data *imap.SelectData) error {
	uids := q.KnownUIDs
	if uids == nil {
		if data.UIDNext <= 1 {
			return nil // The mailbox never had a message.
		}
		uids = imap.UIDSet{{Start: 1, Stop: data.UIDNext - 1}}
	}
	if len(uids) == 0 {
		return nil
	}
	w := &FetchWriter{conn: c}
	return c.session.Fetch(w, uids, &imap.FetchOptions{
		UID:          true,
		Flags:        true,
		ModSeq:       true,
		ChangedSince: q.ModSeq,
		Vanished:     true,
	})
}

func (c *Conn) writeExists(numMessages uint32) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	return enc.Atom("*").SP().Number(numMessages).SP().Atom("EXISTS").CRLF()
}

func (c *Conn) writeObsoleteRecent(n uint32) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	return enc.Atom("*").SP().Number(n).SP().Atom("RECENT").CRLF()
}

func (c *Conn) writeObsoleteUnseen(n uint32) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	enc.Atom("*").SP().Atom("OK").SP()
	enc.Special('[').Atom("UNSEEN").SP().Number(n).Special(']')
	enc.SP().Text("First unseen message")
	return enc.CRLF()
}

func (c *Conn) writeUIDValidity(uidValidity uint32) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	enc.Atom("*").SP().Atom("OK").SP()
	enc.Special('[').Atom("UIDVALIDITY").SP().Number(uidValidity).Special(']')
	enc.SP().Text("UIDs valid")
	return enc.CRLF()
}

func (c *Conn) writeUIDNext(uidNext imap.UID) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	enc.Atom("*").SP().Atom("OK").SP()
	enc.Special('[').Atom("UIDNEXT").SP().UID(uidNext).Special(']')
	enc.SP().Text("Predicted next UID")
	return enc.CRLF()
}

func (c *Conn) writeFlags(flags []imap.Flag) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	enc.Atom("*").SP().Atom("FLAGS").SP().List(len(flags), func(i int) {
		enc.Flag(flags[i])
	})
	return enc.CRLF()
}

func (c *Conn) writePermanentFlags(flags []imap.Flag) error {
	enc := newResponseEncoder(c)
	defer enc.end()
	enc.Atom("*").SP().Atom("OK").SP()
	enc.Special('[').Atom("PERMANENTFLAGS").SP().List(len(flags), func(i int) {
		enc.Flag(flags[i])
	}).Special(']')
	enc.SP().Text("Permanent flags")
	return enc.CRLF()
}
