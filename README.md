# flaremail

Mailboxes on your own domains, running entirely in your own Cloudflare account.

flaremail is open-source email you deploy once and own. Mail for any number of domains arrives through Cloudflare Email Routing, is stored in your account's Durable Objects and R2, and goes out through Cloudflare Email Sending. You read it in a web inbox, in any mail app over IMAP, POP3 and SMTP, or through an HTTP API. Nothing passes through a third-party service, and the project stores no mail or user data of its own.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/YOUR-ACCOUNT/flaremail)

> Replace `YOUR-ACCOUNT` with the account that hosts your public copy of this repository. The button needs a public GitHub or GitLab repository.

- **Web inbox**: three-pane mail with threads, search, drafts, attachments, sender lists and live updates, behind Cloudflare Access.
- **Mail apps**: an IMAP, POP3 and SMTP proxy you run as a container on any small server (`apps/proxy`).
- **Multi-domain**: many domains and mailboxes, addresses shared between mailboxes, catch-alls, plus-addressing.
- **API and webhooks**: scoped API keys, signed webhooks, raw MIME in and out ([docs/api.md](docs/api.md)).

How it fits together, and why, is in [docs/system-design.md](docs/system-design.md).

## Before you start

- A Cloudflare account on the **Workers Paid** plan. On the Free plan, Email Sending only delivers to verified addresses.
- Each domain you want to use must be a zone in that account, using Cloudflare DNS, with no other mail provider's MX records.
- Email Sending is in beta and meant for transactional mail. Cloudflare has not said whether person-to-person mail is acceptable use, and the daily quota is not published ([open question 8](docs/system-design.md#to-decide)). Keep that in mind before moving important mail.

## Deploy

1. Click **Deploy to Cloudflare**. It copies the repository into your GitHub or GitLab account, creates the D1 database, R2 bucket, Durable Object and queues, builds the web inbox and deploys the Worker. It asks for `OWNER_EMAIL`: the address you will sign in with. Use an address **outside** the domains you will add to flaremail.

   Or deploy from your machine:

   ```sh
   pnpm install
   npx wrangler login
   npx wrangler d1 create flaremail          # then add the printed database_id to wrangler.jsonc
   npx wrangler r2 bucket create flaremail-messages
   npx wrangler queues create flaremail-events
   npx wrangler queues create flaremail-email-events
   pnpm run deploy                           # builds, applies D1 migrations, deploys
   ```

2. **Hostnames.** In the Worker's settings, add two Custom Domains on one of your zones, for example `webmail.example.com` for the web inbox and `mailapi.example.com` for the API. The web hostname accepts only Cloudflare Access; every other hostname, including `workers.dev`, accepts only API keys and proxy tokens.

3. **Access.** In Cloudflare Zero Trust, create a self-hosted Access application for the web hostname only, with an Allow policy that includes your email address. Set its cookie to `SameSite=Lax` and `HttpOnly`. Copy the application's audience (AUD) tag.

4. **Variables.** In the Worker's settings, set:

   | Variable | Value |
   | --- | --- |
   | `WEB_HOSTNAME` | `webmail.example.com` |
   | `ACCESS_TEAM_DOMAIN` | `yourteam.cloudflareaccess.com` |
   | `ACCESS_AUD` | the audience tag from step 3 |
   | `OWNER_EMAIL` | set by the button |
   | `CF_ACCOUNT_ID` | optional; found from the API token otherwise |

   Until these are set, the web hostname refuses every request.

5. **API token (optional, recommended).** Add a secret `CF_API_TOKEN` (`npx wrangler secret put CF_API_TOKEN`) so flaremail can set up each domain for you and send mail apps' messages in one call. It needs, for the zones you will use: Zone Read, DNS Read, Zone Settings Edit, Email Routing Rules Edit, Email Sending Edit; and for the account: Queues Read and Event Subscriptions Edit. Without it, you turn on Email Routing and Email Sending per domain in the dashboard, and the web inbox's domain page lists each step.

6. **Sign in.** Open the web hostname. Access signs you in, and flaremail makes `OWNER_EMAIL` the owner. Under **Admin**, add your first domain and create a mailbox with yourself as one of its people.

7. **More people.** Add them under **Admin → People**, and add the same addresses to the Access policy. Access needs an identity provider they can use, such as one-time PIN, Google or GitHub. Don't let people sign in with an address on a flaremail domain through one-time PIN: whoever can read that mailbox could sign in as them.

## Mail apps

Run the proxy on a server you control, with a DNS-only record (not proxied) such as `mail.example.com` pointing at it:

```sh
docker run -d --name flaremail-proxy --restart unless-stopped \
  -p 993:993 -p 995:995 -p 465:465 -p 587:587 -p 80:80 \
  -e PROXY_HOSTNAME=mail.example.com \
  -e FLAREMAIL_API_URL=https://mailapi.example.com \
  -v flaremail-proxy:/data \
  flaremail/proxy
```

Build the image first with `docker build -t flaremail/proxy apps/proxy`. Its settings, including using a certificate you already have, are in [apps/proxy/README.md](apps/proxy/README.md). It obtains its own Let's Encrypt certificate on port 80 and stores nothing else. Then, in the web inbox, open **Settings → Mail apps**, create an app password, and set up the mail app with your full address as the username and `mail.example.com` as the server: IMAP on 993 (SSL/TLS) or POP3 on 995, and SMTP on 465 (SSL/TLS) or 587 (STARTTLS).

## Develop

Requirements: Node.js 22+, pnpm, and Go 1.25+ for the proxy.

```sh
pnpm install
pnpm --filter @flaremail/worker db:migrate:local
pnpm dev
```

`pnpm dev` starts the Worker on http://localhost:8787 and the web inbox on http://localhost:5173. Locally, `localhost` is the web hostname and you are signed in as `owner@example.com` without Access (`DEV_AUTH_EMAIL`, which only works on `localhost`). `127.0.0.1:8787` acts as the API hostname.

Deliver a test message to the local Worker:

```sh
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=bob@example.org&to=alice@example.com" \
  --data-binary @message.eml
```

Messages sent locally are written as `.eml` files under `.wrangler/tmp/`.

| Command | Does |
| --- | --- |
| `pnpm test` | Worker tests in the Workers runtime (`apps/worker/test`). |
| `pnpm check-types` | Type-checks every package. |
| `pnpm build` | Builds the web inbox into `apps/web/dist`, which the Worker serves. |
| `cd apps/proxy && go test ./...` | Proxy tests. |

### Layout

```text
apps/
  worker/   the Worker: email handler, HTTP API, mailbox Durable Object, queue consumers
  web/      the web inbox: React, TanStack Router and TanStack Query, built by Vite
  proxy/    IMAP, POP3 and SMTP proxy in Go, shipped as a container
packages/
  api/      API request and response types shared by the Worker and the web inbox
docs/
  system-design.md   how and why
  api.md             HTTP API reference
wrangler.jsonc       the Worker's configuration, at the root so the Deploy button can build the whole workspace
```

## License

MIT
