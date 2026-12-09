module github.com/flaremail/flaremail/apps/proxy

go 1.25.0

require (
	github.com/coder/websocket v1.8.15
	github.com/emersion/go-imap/v2 v2.0.0-beta.9
	github.com/emersion/go-sasl v0.0.0-20241020182733-b788ff22d5a6
	github.com/emersion/go-smtp v0.26.0
	golang.org/x/crypto v0.55.0
)

require (
	github.com/emersion/go-message v0.18.2 // indirect
	golang.org/x/net v0.57.0 // indirect
	golang.org/x/text v0.41.0 // indirect
)

replace github.com/emersion/go-imap/v2 => ./third_party/go-imap
