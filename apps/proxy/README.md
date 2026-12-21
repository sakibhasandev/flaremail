# flaremail proxy

The proxy lets ordinary mail apps (Apple Mail, Thunderbird, Outlook, phones) use a flaremail deployment. It accepts IMAP, POP3 and SMTP submission and turns each command into calls to the Worker's HTTP API. See [section 7 of the system design](../../docs/system-design.md#7-the-proxy).

It is not a mail server. Mail arrives through Cloudflare Email Routing and leaves through Cloudflare Email Sending, so the proxy needs no port 25, no reverse DNS and no sending reputation.

**It stores nothing but its TLS certificate.** No mail, no database, no Cloudflare credentials. Each connection keeps the user's login and its IMAP state (selected folder, sequence numbers) in memory and forgets them when it closes. You can delete the container at any time, run two of them behind one DNS name, or move it to another server; nothing is lost.

## Running it

The easy way: in flaremail's web inbox, open **Admin → Mail apps** (or the Mail apps page during setup). flaremail adds the DNS record and shows a command to run on the server as root:

```sh
curl -fsSL https://flaremail.you.workers.dev/proxy/install.sh | sudo sh
```

The Worker serves the script with your values filled in. It installs Docker if needed, builds this image from the source your deployment serves (`/proxy/source.tar.gz`), and starts the container as below. Then **Test the proxy** on the same page checks every port, the certificate, and that the proxy reaches the API.

The script also installs an updater, `/usr/local/sbin/flaremail-proxy-update`, run by the systemd service `flaremail-proxy-update`. Once a minute it asks flaremail whether you pressed **Update proxy** under Admin → Mail apps; if so, it downloads the source again, builds the image and restarts the container, keeping the certificate. It changes nothing outside Docker. `journalctl -u flaremail-proxy-update` shows what it did. On a server without systemd, run the install command again to update.

By hand:

1. Add a DNS record such as `mail.example.com` that points at the server. It must be **DNS only** (grey cloud), because Cloudflare's HTTP proxy does not carry mail ports.
2. Open ports 993, 995, 465, 587 and 80 on the server's firewall. Port 80 is used to get and renew the Let's Encrypt certificate, and to tell flaremail which version runs.
3. Run the container:

```sh
docker run -d --name flaremail-proxy --restart unless-stopped \
  -p 993:993 -p 995:995 -p 465:465 -p 587:587 -p 80:80 \
  -e PROXY_HOSTNAME=mail.example.com \
  -e FLAREMAIL_API_URL=https://mailapi.example.com \
  -v flaremail-proxy:/data \
  flaremail/proxy
```

4. In a mail app, enter `mail.example.com` as the incoming and outgoing server, the full email address as the username, and an app password created in the web inbox as the password.

| Protocol | Port | Security          |
| -------- | ---- | ----------------- |
| IMAP     | 993  | SSL/TLS           |
| POP3     | 995  | SSL/TLS           |
| SMTP     | 465  | SSL/TLS           |
| SMTP     | 587  | STARTTLS          |

Users on every domain use the same server name: the address in the login selects the mailbox.

To build the image yourself:

```sh
docker build -t flaremail/proxy apps/proxy          # from the repository root
docker build --build-arg VERSION=1.0.0 -t flaremail/proxy .   # from apps/proxy
```

`VERSION` is what the proxy says it runs, at `http://<PROXY_HOSTNAME>/flaremail-proxy/version` on port 80, as `{"version":"…"}`. flaremail compares it with its own version of the source to offer an update. The updater sets it; a build without it says `dev`.

## Configuration

Everything is set with environment variables.

| Variable             | Default   | Meaning                                                                                                     |
| -------------------- | --------- | ----------------------------------------------------------------------------------------------------------- |
| `PROXY_HOSTNAME`     | required  | The proxy's own DNS name, such as `mail.example.com`. The certificate is issued for it.                     |
| `FLAREMAIL_API_URL`  | required  | The Worker's API hostname, such as `https://mailapi.example.com`. A trailing `/v1` is accepted.             |
| `DATA_DIR`           | `/data`   | Where the Let's Encrypt account key and certificate are cached. The only thing the proxy writes.            |
| `TLS_CERT_FILE`      |           | PEM certificate chain to use instead of Let's Encrypt. Set together with `TLS_KEY_FILE`.                    |
| `TLS_KEY_FILE`       |           | PEM private key for `TLS_CERT_FILE`. Both files are re-read within a minute after they change.             |
| `ACME_EMAIL`         |           | Optional contact address given to Let's Encrypt for expiry notices.                                        |
| `ACME_DIRECTORY_URL` |           | Optional ACME directory, such as Let's Encrypt staging while testing.                                       |
| `IMAPS_ADDR`         | `:993`    | IMAP listen address (implicit TLS). `off` turns it off.                                                     |
| `POP3S_ADDR`         | `:995`    | POP3 listen address (implicit TLS). `off` turns it off.                                                     |
| `SMTPS_ADDR`         | `:465`    | SMTP submission listen address (implicit TLS). `off` turns it off.                                          |
| `SUBMISSION_ADDR`    | `:587`    | SMTP submission listen address (STARTTLS). `off` turns it off.                                              |
| `HTTP_ADDR`          | `:80`     | Listen address for Let's Encrypt HTTP-01 challenges and the version. With `TLS_CERT_FILE` it serves only the version, and the proxy starts without it if the port is taken. `off` turns it off. |
| `MAX_CONNECTIONS`    | `2000`    | Most connections open at once to the mail ports (IMAP, POP3 and both SMTP ports together). Further connections are closed at once and mail apps try again later. `0` turns the limit off. |
| `MAX_CONNECTIONS_PER_IP` | `100` | Most of those from one client address (one /64 for IPv6). Raise it if many people share one address; set `0` if the proxy sees every client from the same address, as behind a load balancer. |
| `LOG_LEVEL`          | `info`    | `debug`, `info`, `warn` or `error`.                                                                         |

### Certificates

By default the proxy gets a certificate from Let's Encrypt with the HTTP-01 challenge, so port 80 must be reachable from the internet at `PROXY_HOSTNAME`. It asks for the certificate at start-up (until it arrives, usually within a minute, TLS connections are refused at once and mail apps try again later), renews it about 30 days before it expires, and keeps it in `DATA_DIR` so a restart does not ask again. Keep `/data` on a volume: without it, every new container requests a new certificate and can hit Let's Encrypt's rate limits.

If you already have a certificate (for example from a reverse proxy or a DNS-01 client), mount it and set `TLS_CERT_FILE` and `TLS_KEY_FILE`. Port 80 then only tells flaremail which version runs, so that Admin → Mail apps can offer updates. The proxy works without it: if something else on the server has the port, the proxy logs a warning and carries on.

### Permissions

The image runs as the unprivileged user 65532. A named volume (as above) is created with the right owner. If you bind-mount a host directory instead, make it writable for that user first:

```sh
mkdir -p /srv/flaremail-proxy && sudo chown 65532:65532 /srv/flaremail-proxy
docker run ... -v /srv/flaremail-proxy:/data flaremail/proxy
```

Docker lets unprivileged processes bind ports below 1024 inside a container's own network namespace. With `--network host` that is not the case: either set the `*_ADDR` variables to high ports and forward to them, or add `--user 0`.

## Behaviour

**Logins** are accepted only over TLS (on 587 only after `STARTTLS`). The username is the full email address and the password is an app password. The proxy sends them to `POST /v1/sessions` with the client's IP address and gets a short-lived token for that one mailbox; it renews the token before it expires and keeps the password only in the memory of that connection. Too many failed logins are refused by the Worker for a while (`[UNAVAILABLE]` in IMAP, `[SYS/TEMP]` in POP3, `454` in SMTP). Each failed login is answered after a second, and IMAP and POP3 end the connection after the third. When something in front of the Worker refuses the proxy, such as a Cloudflare WAF or IP access rule on the API's hostname, mail apps are told the service is unavailable rather than that the password is wrong, and the proxy logs an error with the HTTP status (and the Cloudflare Ray ID, to find the event under Security, Events).

**IMAP** is IMAP4rev1 with IDLE, UIDPLUS, MOVE, CONDSTORE, QRESYNC, SPECIAL-USE, NAMESPACE, CHILDREN, LIST-EXTENDED, LIST-STATUS, STATUS=SIZE, UNSELECT, APPENDLIMIT, LITERAL- and AUTHENTICATE PLAIN. Literals over 4 KiB are synchronizing, so a message over the 25 MiB limit is refused before the mail app sends it. Flags, sizes, envelopes, structures and headers come from the mailbox index; message bodies and parts are streamed from R2 with byte ranges and never buffered whole. `SEARCH` on headers, flags, dates and sizes runs on the index; `BODY` and `TEXT` use the Worker's full-text search. While a client idles, the proxy holds a WebSocket to the mailbox and reports new mail, flag changes and expunges within about a second. Changes made by other clients also show up on the next command. With QRESYNC, a mail app that reconnects is sent only the flag changes and removals since its last session, from the mailbox's change counter and 30 days of removal records. The proxy uses a patched copy of go-imap for these two extensions (`third_party/go-imap`).

**POP3** sees only the inbox. The message list is fixed at login. `RETR` marks a message as read and `DELE` moves it to Trash, both when the client sends `QUIT`; a dropped connection changes nothing. Supported: `USER`, `PASS`, `AUTH PLAIN`, `CAPA`, `STAT`, `LIST`, `UIDL`, `RETR`, `TOP`, `DELE`, `RSET`, `NOOP`, `QUIT`.

**SMTP** submission takes `AUTH PLAIN` and `AUTH LOGIN`, at most 50 recipients and 25 MiB per message. The envelope sender is accepted as given; the Worker checks that the message's `From` address belongs to the mailbox. Mail apps save their own copy to Sent over IMAP, so the proxy asks the Worker not to save another. Worker errors become SMTP replies: rate limits and daily sending limits are temporary (`451`, `452`), a suppressed recipient or a sender that is not allowed is `550`, a message that is too big is `552`. A message may take as long as it needs to upload; the connection ends only after 10 minutes without data. A message with a `Message-ID` is sent with an `Idempotency-Key` made from its recipients and bytes, so a mail app that sends it again after losing the reply (or after a proxy restart) does not send a second copy: the Worker answers with the first send's result, or `451` while that is still going.

**Logs** go to standard error, one line per event: logins, logouts, failures and sends with counts and sizes. They never contain passwords, message contents or subjects.

## Development

```sh
cd apps/proxy
go vet ./...
go test ./...
go build -o flaremail-proxy ./cmd/flaremail-proxy
```

To try it against a local Worker (`wrangler dev`), use a self-signed certificate and high ports:

```sh
openssl req -x509 -newkey rsa:2048 -nodes -days 30 -subj /CN=localhost \
  -keyout key.pem -out cert.pem
PROXY_HOSTNAME=localhost FLAREMAIL_API_URL=http://127.0.0.1:8787 \
TLS_CERT_FILE=cert.pem TLS_KEY_FILE=key.pem HTTP_ADDR=off \
IMAPS_ADDR=127.0.0.1:1993 POP3S_ADDR=127.0.0.1:1995 \
SMTPS_ADDR=127.0.0.1:1465 SUBMISSION_ADDR=127.0.0.1:1587 \
./flaremail-proxy
```

```sh
openssl s_client -quiet -connect 127.0.0.1:1993          # IMAP
openssl s_client -quiet -connect 127.0.0.1:1995          # POP3
openssl s_client -quiet -starttls smtp -connect 127.0.0.1:1587
```

Layout:

```text
cmd/flaremail-proxy   main: configuration, listeners, shutdown
internal/config       environment variables
internal/connlimit    caps on open connections, in total and per client address
internal/tlsconf      Let's Encrypt (autocert) or certificate files; implicit-TLS listeners
internal/api          Worker API client: sessions, token renewal, live events
internal/imapbackend  IMAP on go-imap v2 (folders, sync, fetch, store, search)
internal/pop3         POP3 server
internal/smtpbackend  SMTP submission on go-smtp
internal/uidset       UID set parsing and formatting
internal/testcert     self-signed certificate for tests
third_party/go-imap   go-imap v2 with CONDSTORE and QRESYNC added (see its README)
```
