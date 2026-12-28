# go-imap, patched for CONDSTORE and QRESYNC

A copy of [github.com/emersion/go-imap/v2](https://github.com/emersion/go-imap)
at `v2.0.0-beta.9` (MIT, see LICENSE). The proxy's `go.mod` points at it with a
`replace` directive. Upstream's server package has no CONDSTORE or QRESYNC
(RFC 7162), and those extensions touch command parsing, response codes and the
session interface, so a backend cannot add them from outside.

Left out: `imapclient`, `cmd` and `imapserver/imapmemserver`, which the proxy
does not use. Everything else is upstream's, with these changes:

- `select.go`, `fetch.go`, `store.go`, `search.go`, `response.go`: the
  `SelectOptions.QResync`, `FetchOptions.Vanished` and
  `StoreOptions.Conditional` options, the HIGHESTMODSEQ, NOMODSEQ, MODIFIED and
  CLOSED response codes, and `SearchCriteria.And` keeping the MODSEQ key.
- `imapserver/session.go`: the `SessionCondStore` interface. Its comment lists
  what a session that implements it must do.
- `imapserver/capability.go`, `enable.go`: CONDSTORE and QRESYNC, and ENABLE
  for both.
- `imapserver/select.go`: the CONDSTORE and QRESYNC parameters of SELECT and
  EXAMINE, HIGHESTMODSEQ or NOMODSEQ, and the QRESYNC resync, which calls the
  session's `Fetch` with `CHANGEDSINCE` and `VANISHED`.
- `imapserver/fetch.go`: the MODSEQ item, the CHANGEDSINCE and VANISHED
  modifiers, `FetchWriter.WriteModSeq` and `WriteVanished`.
- `imapserver/store.go`: the UNCHANGEDSINCE modifier.
- `imapserver/search.go`: the MODSEQ key and the `(MODSEQ n)` result.
- `imapserver/status.go`, `list.go`: the HIGHESTMODSEQ status item.
- `imapserver/expunge.go`, `move.go`: VANISHED once QRESYNC is on.
- `imapserver/conn.go`: when CONDSTORE counts as enabled, HIGHESTMODSEQ in the
  tagged OK of EXPUNGE and MOVE, OK-typed errors (for MODIFIED), and the
  `UpdateWriter` methods `WriteMessageFlagsModSeq`, `WriteVanished` and
  `WriteHighestModSeq`.

One change is a fix, not part of the two extensions:

- `imapserver/authenticate.go`: AUTHENTICATE takes the response encoder only
  to write a line, not for the whole exchange. Upstream holds it while the
  session's `Login` runs, so a `Login` that writes to the connection, as the
  proxy's does to say BYE after too many failed logins, waited on the
  encoder's lock forever and the connection never closed.

To see the patch:

```sh
go mod download github.com/emersion/go-imap/v2@v2.0.0-beta.9
diff -ru "$(go env GOMODCACHE)/github.com/emersion/go-imap/v2@v2.0.0-beta.9" third_party/go-imap
```

Upstream's tests still pass: `go test ./...` in this directory.
