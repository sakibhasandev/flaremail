package pop3

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"strings"
)

// command is one parsed POP3 command.
type command struct {
	name string
	args []string
	// rest is everything after the command name, for PASS, whose argument
	// may contain spaces.
	rest string
}

var errLineTooLong = errors.New("pop3: command line too long")

// maxLine is the longest command line accepted (RFC 2449 allows 255 octets;
// SASL responses can be longer).
const maxLine = 4096

// readLine reads one CRLF- or LF-terminated line without its line ending.
func readLine(r *bufio.Reader) (string, error) {
	var buf []byte
	for {
		chunk, err := r.ReadSlice('\n')
		buf = append(buf, chunk...)
		if len(buf) > maxLine {
			return "", errLineTooLong
		}
		if err == bufio.ErrBufferFull {
			continue
		}
		if err != nil {
			if err == io.EOF && len(buf) > 0 {
				return "", io.ErrUnexpectedEOF
			}
			return "", err
		}
		return strings.TrimRight(string(buf), "\r\n"), nil
	}
}

// parseCommand splits a command line. Command names are case-insensitive.
func parseCommand(line string) command {
	name, rest, _ := strings.Cut(line, " ")
	return command{
		name: strings.ToUpper(strings.TrimSpace(name)),
		args: strings.Fields(rest),
		rest: strings.TrimSpace(rest),
	}
}

// dotWriter writes a POP3 multi-line response body: lines end in CRLF,
// lines that start with "." get another ".", and Close writes the final
// ".\r\n".
type dotWriter struct {
	w io.Writer
	// state: at the start of a line, after a CR, or inside a line.
	bol, cr bool
	buf     bytes.Buffer
}

func newDotWriter(w io.Writer) *dotWriter { return &dotWriter{w: w, bol: true} }

func (d *dotWriter) Write(p []byte) (int, error) {
	d.buf.Reset()
	for _, c := range p {
		switch {
		case c == '\n':
			if !d.cr {
				d.buf.WriteByte('\r')
			}
			d.buf.WriteByte('\n')
			d.bol, d.cr = true, false
			continue
		case d.cr:
			// A bare CR inside a line: keep it as is.
			d.cr = false
		}
		if d.bol && c == '.' {
			d.buf.WriteByte('.')
		}
		d.bol = false
		if c == '\r' {
			d.cr = true
		}
		d.buf.WriteByte(c)
	}
	if _, err := d.w.Write(d.buf.Bytes()); err != nil {
		return 0, err
	}
	return len(p), nil
}

// Close ends the response, adding a line ending if the body lacked one.
func (d *dotWriter) Close() error {
	end := ".\r\n"
	if d.cr {
		end = "\n" + end
	} else if !d.bol {
		end = "\r\n" + end
	}
	_, err := io.WriteString(d.w, end)
	return err
}

// topWriter passes on a message's header and the first n lines of its
// body, then reports errTopDone.
type topWriter struct {
	w        io.Writer
	n        int
	inBody   bool
	lineLen  int // bytes in the current line, ignoring CR
	lines    int
	finished bool
}

var errTopDone = errors.New("pop3: TOP limit reached")

func (t *topWriter) Write(p []byte) (int, error) {
	if t.finished {
		return 0, errTopDone
	}
	if t.inBody && t.n == 0 {
		t.finished = true
		return 0, errTopDone
	}
	for i, c := range p {
		if c != '\n' {
			if c != '\r' {
				t.lineLen++
			}
			continue
		}
		if !t.inBody {
			if t.lineLen == 0 {
				t.inBody = true
				if t.n == 0 {
					t.finished = true
					if _, err := t.w.Write(p[:i+1]); err != nil {
						return 0, err
					}
					return i + 1, errTopDone
				}
			}
		} else {
			t.lines++
			if t.lines >= t.n {
				t.finished = true
				if _, err := t.w.Write(p[:i+1]); err != nil {
					return 0, err
				}
				return i + 1, errTopDone
			}
		}
		t.lineLen = 0
	}
	if _, err := t.w.Write(p); err != nil {
		return 0, err
	}
	return len(p), nil
}

// done reports whether the header and n body lines were written.
func (t *topWriter) done() bool { return t.finished }
