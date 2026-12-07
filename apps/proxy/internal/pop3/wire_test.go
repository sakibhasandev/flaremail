package pop3

import (
	"bufio"
	"bytes"
	"errors"
	"reflect"
	"strings"
	"testing"
)

func TestParseCommand(t *testing.T) {
	cases := []struct {
		line string
		want command
	}{
		{"STAT", command{name: "STAT"}},
		{"list 3", command{name: "LIST", args: []string{"3"}, rest: "3"}},
		{"TOP 1 10", command{name: "TOP", args: []string{"1", "10"}, rest: "1 10"}},
		{"PASS abcd efgh ijkl mnop", command{name: "PASS", args: []string{"abcd", "efgh", "ijkl", "mnop"}, rest: "abcd efgh ijkl mnop"}},
		{"USER alice@example.com ", command{name: "USER", args: []string{"alice@example.com"}, rest: "alice@example.com"}},
	}
	for _, c := range cases {
		got := parseCommand(c.line)
		if got.name != c.want.name || got.rest != c.want.rest || !reflect.DeepEqual(got.args, c.want.args) && len(got.args)+len(c.want.args) > 0 {
			t.Errorf("parseCommand(%q) = %+v, want %+v", c.line, got, c.want)
		}
	}
}

func TestReadLine(t *testing.T) {
	r := bufio.NewReaderSize(strings.NewReader("USER a\r\nPASS b\nQUIT"), 16)
	for _, want := range []string{"USER a", "PASS b"} {
		got, err := readLine(r)
		if err != nil || got != want {
			t.Fatalf("readLine = %q, %v; want %q", got, err, want)
		}
	}
	if _, err := readLine(r); err == nil {
		t.Fatal("expected an error for a line without an ending")
	}
	long := bufio.NewReaderSize(strings.NewReader(strings.Repeat("x", maxLine+10)+"\r\n"), 16)
	if _, err := readLine(long); !errors.Is(err, errLineTooLong) {
		t.Fatalf("long line: %v", err)
	}
}

func TestDotWriter(t *testing.T) {
	cases := []struct {
		in   []string
		want string
	}{
		{[]string{"a\r\nb\r\n"}, "a\r\nb\r\n.\r\n"},
		{[]string{"a\nb"}, "a\r\nb\r\n.\r\n"},
		{[]string{".hidden\r\n..two\r\n"}, "..hidden\r\n...two\r\n.\r\n"},
		{[]string{"x\r", "\n.", "y\r\n"}, "x\r\n..y\r\n.\r\n"},
		{[]string{""}, ".\r\n"},
		{[]string{"end\r"}, "end\r\n.\r\n"},
	}
	for _, c := range cases {
		var out bytes.Buffer
		d := newDotWriter(&out)
		for _, chunk := range c.in {
			if _, err := d.Write([]byte(chunk)); err != nil {
				t.Fatal(err)
			}
		}
		if err := d.Close(); err != nil {
			t.Fatal(err)
		}
		if out.String() != c.want {
			t.Errorf("dotWriter(%q) = %q, want %q", c.in, out.String(), c.want)
		}
	}
}

func TestTopWriter(t *testing.T) {
	msg := "From: a\r\nSubject: b\r\n\r\nline1\r\nline2\r\nline3\r\n"
	cases := []struct {
		n    int
		want string
	}{
		{0, "From: a\r\nSubject: b\r\n\r\n"},
		{1, "From: a\r\nSubject: b\r\n\r\nline1\r\n"},
		{2, "From: a\r\nSubject: b\r\n\r\nline1\r\nline2\r\n"},
		{10, msg},
	}
	for _, c := range cases {
		for _, chunk := range []int{1, 3, len(msg)} {
			var out bytes.Buffer
			tw := &topWriter{w: &out, n: c.n}
			data := []byte(msg)
			for len(data) > 0 {
				k := min(chunk, len(data))
				_, err := tw.Write(data[:k])
				data = data[k:]
				if errors.Is(err, errTopDone) {
					break
				}
				if err != nil {
					t.Fatal(err)
				}
			}
			if out.String() != c.want {
				t.Errorf("TOP %d (chunks of %d) = %q, want %q", c.n, chunk, out.String(), c.want)
			}
		}
	}
}
