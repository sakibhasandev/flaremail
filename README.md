![The flaremail web inbox, with Primary, Promotions, Social and Updates tabs](docs/images/inbox.png)

<p align="center">
  <a href="https://github.com/sakibhasandev/flaremail/stargazers"><img alt="GitHub stars" src="https://img.shields.io/github/stars/sakibhasandev/flaremail?style=social"></a>
  <a href="https://github.com/sakibhasandev/flaremail/forks"><img alt="GitHub forks" src="https://img.shields.io/github/forks/sakibhasandev/flaremail?style=social"></a>
  <a href="https://github.com/sakibhasandev/flaremail/issues"><img alt="Open issues" src="https://img.shields.io/github/issues/sakibhasandev/flaremail"></a>
  <a href="https://github.com/sakibhasandev/flaremail/issues?q=is%3Aissue%20is%3Aclosed"><img alt="Closed issues" src="https://img.shields.io/github/issues-closed/sakibhasandev/flaremail"></a>
  <a href="https://github.com/sakibhasandev/flaremail/pulls"><img alt="Open pull requests" src="https://img.shields.io/github/issues-pr/sakibhasandev/flaremail"></a>
  <a href="https://github.com/sakibhasandev/flaremail/pulls?q=is%3Apr%20is%3Aclosed"><img alt="Closed pull requests" src="https://img.shields.io/github/issues-pr-closed/sakibhasandev/flaremail"></a>
  <br>
  <a href="https://github.com/sakibhasandev/flaremail/commits/main"><img alt="Last commit" src="https://img.shields.io/github/last-commit/sakibhasandev/flaremail"></a>
  <a href="https://github.com/sakibhasandev/flaremail/releases/latest"><img alt="Latest release" src="https://img.shields.io/github/v/release/sakibhasandev/flaremail"></a>
  <a href="#install-count"><img alt="Installs" src="https://img.shields.io/endpoint?url=https%3A%2F%2Fflaremail.sakibhasan.dev%2Fv1%2Fbadge"></a>
</p>

# flaremail

Mailboxes on your own domains, running entirely in your own Cloudflare account.

flaremail is open-source email you deploy once and own. Mail for any number of domains arrives through Cloudflare Email Routing, is stored in your account's Durable Objects and R2, and goes out through Cloudflare Email Sending. You read it in a web inbox, in any mail app over IMAP, POP3 and SMTP, or through an HTTP API. Nothing passes through a third-party service, and the project stores no mail or user data of its own.

- **Web inbox**: three-pane mail with threads, search, drafts, attachments, sender lists and live updates, behind Cloudflare Access.
- **Mail apps**: an IMAP, POP3 and SMTP proxy you run as a container on any small server (`apps/proxy`).
- **Multi-domain**: many domains and mailboxes, addresses shared between mailboxes, catch-alls, plus-addressing.
- **API and webhooks**: scoped API keys, signed webhooks, raw MIME in and out ([docs/api.md](docs/api.md)).
- **AI agents**: an admin can connect Claude or another AI agent to a mailbox through its MCP server, to search, read and organize mail, and send it if allowed ([docs/api.md](docs/api.md#mcp-server-for-ai-agents)). The mail it reads goes to that agent's service.

How it fits together, and why, is in [docs/system-design.md](docs/system-design.md).

## Videos

| [Set up flaremail](https://youtu.be/-Lu1mPS1-oQ) (4:33) | [Use it in mail apps](https://youtu.be/6AyA0c1XIKk) (2:14) |
| --- | --- |
| [![Set up flaremail, from the GitHub page to your first email](https://img.youtube.com/vi/-Lu1mPS1-oQ/maxresdefault.jpg)](https://youtu.be/-Lu1mPS1-oQ) | [![flaremail in Apple Mail, Outlook and Thunderbird](https://img.youtube.com/vi/6AyA0c1XIKk/maxresdefault.jpg)](https://youtu.be/6AyA0c1XIKk) |
| From the GitHub page to your first email: the API token, Deploy to Cloudflare, and the setup page. | Apple Mail, Outlook and Thunderbird through the IMAP and SMTP proxy, on a small server of yours. |

## Before you start

- A Cloudflare account on the **Workers Paid** plan. On the Free plan, Email Sending only delivers to verified addresses.
- Each domain you want to use must be a zone in that account, using Cloudflare DNS, with no other mail provider's MX records.
- Email Sending is in beta and meant for transactional mail. Cloudflare has not said whether person-to-person mail is acceptable use, and the daily quota is not published ([open question 8](docs/system-design.md#to-decide)). Keep that in mind before moving important mail.
- For mail apps (optional): any small Linux server with a public IP address, such as a VPS.

## Deploy

The [setup video](https://youtu.be/-Lu1mPS1-oQ) walks through these steps.

1. **Create an API token.** flaremail sets itself up in your account with it. [Open Cloudflare's token page with flaremail's permissions ticked](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22email_routing_rule%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22email_sending%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22queues%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22vectorize%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=*&zoneId=all&name=flaremail) and create the token. Keep a copy of it.

   To make the token by hand instead, choose **Create Custom Token** and add these eleven permissions:

   | Type | Permission | Access | Used to |
   | --- | --- | --- | --- |
   | Account | Workers Scripts | Edit | Serve the web inbox on a hostname of yours (a Workers Custom Domain), check that the Worker mail is routed to exists, and find its workers.dev address. |
   | Account | Queues | Edit | Find flaremail's events queue and subscribe it to Email Sending's delivery events. |
   | Account | Access: Apps and Policies | Edit | Put Cloudflare Access in front of the web inbox and keep its list of people in step with flaremail's. |
   | Account | Access: Organizations, Identity Providers, and Groups | Edit | Set up your Zero Trust organization and turn on one-time PIN sign-in. |
   | Account | Vectorize | Edit | Make and delete each mailbox's search index, for mailboxes where an admin turns on search by meaning. |
   | Account | Email Sending | Edit | Turn on Email Sending for each domain, and send mail. |
   | Zone | Zone | Read | Find your domains. |
   | Zone | DNS | Edit | Check each domain's records, and point the mail server's name at your server. |
   | Zone | Zone Settings | Edit | Turn on Email Routing for each domain. |
   | Zone | Email Routing Rules | Edit | Route each domain's mail to flaremail: the catch-all rule and per-address rules. Remove the domain's earlier rules, which would send its mail elsewhere. |
   | Zone | Workers Routes | Edit | Serve the web inbox on a hostname of yours. |

   Under **Account Resources**, include the account you deploy to. Under **Zone Resources**, include **All zones from an account** (that account), or only the zones whose domains you will use with flaremail.

2. **Deploy.** Click **Deploy to Cloudflare**:

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sakibhasandev/flaremail)

   It copies the repository into your GitHub or GitLab account, creates the D1 database, R2 bucket, Durable Objects and queues, builds the web inbox and deploys the Worker. When it asks for `FLAREMAIL_CF_API_TOKEN`, paste the token. For `CF_ACCOUNT_ID`, give the ID of the account you deploy to: the 32 characters after `dash.cloudflare.com/` in the address bar when you are in that account. Setup asks for everything else. The copy leaves out the workflow that keeps it up to date; add it once, as [Updating](#updating) describes.

   Or deploy from your machine:

   ```sh
   pnpm install
   npx wrangler login
   npx wrangler d1 create flaremail          # then add the printed database_id to wrangler.jsonc
   npx wrangler r2 bucket create flaremail-messages
   npx wrangler queues create flaremail-events
   npx wrangler queues create flaremail-email-events
   pnpm run deploy                           # builds, applies D1 migrations, deploys
   npx wrangler secret put FLAREMAIL_CF_API_TOKEN
   ```

3. **Set up.** Open the Worker's `workers.dev` address, such as `https://flaremail.you.workers.dev`. Anyone could open it, so it first asks for the token again, to tell that it is you; it compares the two and stores neither. Then it asks for:

   - **Domain**: the domain to receive mail on.
   - **You**: the address you sign in with, outside that domain, and your own mailbox's address.
   - **People**: others to add, each with a mailbox of their own or a share of yours.
   - **Default settings** and **Theme**: how the web inbox starts out for everyone, and what new mailboxes get.
   - **Sign-in**: the web inbox's address, such as `webmail.example.com`, and a Zero Trust team name if the account has none.
   - **Mail apps** (optional): see below.

   Then it sets everything up while you watch: Email Routing and Email Sending for the domain, the people and mailboxes, a Custom Domain for the web inbox, and a Cloudflare Access application with one-time PIN sign-in whose policy lists your people. A step that fails says why and can be run again.

4. **Sign in.** Open the web inbox. Access emails you a code, and you are in. From now on the `workers.dev` address serves only the API.

**People.** Add and remove them under **Admin → People**; flaremail updates the Access policy to match. Don't let people sign in with an address on a flaremail domain through one-time PIN: whoever can read that mailbox could sign in as them. The admin screen warns about it.

**If something goes wrong.** Setup keeps what it chose in the D1 database, and Worker variables take precedence, so you can always override it: set `WEB_HOSTNAME`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` (and `OWNER_EMAIL` to let a new owner sign in) in the Worker's settings. To run setup again, run `npx wrangler d1 execute flaremail --remote --command "DELETE FROM settings WHERE key = 'setup_completed_at'"` and open the `workers.dev` address. If you lose the token, create a new one and replace the secret.

## Mail apps

Apple Mail, Outlook, Thunderbird and phones reach flaremail through its proxy, which you run on a server of yours. It stores no mail: it turns IMAP, POP3 and SMTP into calls to the Worker's API ([apps/proxy](apps/proxy/README.md)). The [mail apps video](https://youtu.be/6AyA0c1XIKk) sets it up and adds the account in Thunderbird.

Set it up on setup's **Mail apps** page, or later under **Admin → Mail apps**:

1. Enter the server's public IP address. flaremail points a name such as `mail.example.com` at it, with a DNS-only record.
2. Run the command it shows on the server, as root:

   ```sh
   curl -fsSL https://flaremail.you.workers.dev/proxy/install.sh | sudo sh
   ```

   It installs Docker if needed, builds the proxy from the source your deployment serves, and starts it on ports 80 (for its Let's Encrypt certificate), 993, 995, 465 and 587. If your provider has a firewall of its own, allow those ports there. It also installs a small service that asks flaremail for updates, so later you update the proxy with **Update proxy** under **Admin → Mail apps**, without signing in to the server.
3. Click **Test the proxy**. flaremail connects to it like a mail app on every port, checks the certificate, and checks that the proxy reaches the API.

Each person then creates an app password in the web inbox under **Settings → Mail apps**, and sets up their mail app with their full address as the username and the proxy's name as the server: IMAP on 993 (SSL/TLS) or POP3 on 995, and SMTP on 465 (SSL/TLS) or 587 (STARTTLS).

## Updating

**A copy made with the Deploy button** updates itself once it has its **Update flaremail** workflow. The button leaves the `.github` folder out of the copy it makes, so add the workflow once after deploying: under **Admin → Overview → Updates**, click **Add the update workflow**. GitHub opens your copy with `.github/workflows/update.yml` filled in; click **Commit changes**. The file is the same as `github/workflows/update.yml`, which the button does copy. flaremail learns your copy's address when Workers Builds builds it; if it could not, Admin asks you to paste it. Updating by hand, below, also adds the workflow.

From then on, once a day, the workflow merges in the latest flaremail release and commits it, and Workers Builds deploys the commit. A release is a tag such as `v1.2.0`; changes on flaremail's `main` branch that are not released yet, and pre-releases such as `v1.2.0-rc.1`, are not taken. The deploy applies any new D1 migrations, and each mailbox upgrades its own data when it next runs. If the update changed the proxy, **Admin → Mail apps** then offers **Update proxy**.

A deployment made before 2026-12-08 cannot take later versions: that version changed how the database and each mailbox store their data, and the deploy stops with an explanation and changes nothing. Stay on the version you have, or deploy flaremail again into a new D1 database and mailboxes. Mail is not carried over.

- To update right away, open your copy on GitHub, go to **Actions → Update flaremail** and click **Run workflow**. To stop automatic updates, disable the workflow there.
- **Admin** tells you when a release is out. Once a day it reads [flaremail's releases feed](https://github.com/sakibhasandev/flaremail/releases.atom) and looks on GitHub for the workflow in your copy; it sends nothing about your deployment. If your copy has not taken a release two days after it came out, the notice says why: the workflow is missing, and the notice adds it, or it stopped on a conflict or was turned off. GitHub turns off scheduled workflows in a public repository after 60 days without activity, so enable it again under **Actions**. flaremail cannot see into a private copy, so there it only says the workflow may be missing. **Admin → Overview** shows which version you run.
- Changes you made in your copy are kept. If flaremail changed the same lines, the workflow stops, names the files, and changes nothing; update by hand, below, to merge them.
- The workflow cannot change its own file. When flaremail changes it, the run says so; copy `github/workflows/update.yml`, which the update brings, over `.github/workflows/update.yml`.

The button's copy is not a fork, so GitHub's **Sync fork** and `git pull` don't work on it.

**By hand**, for a GitHub copy without the workflow (it has no `.github/workflows/update.yml`), a copy on GitLab, or after the workflow stopped on a conflict:

```sh
git clone <your copy's URL> flaremail && cd flaremail
git fetch https://github.com/sakibhasandev/flaremail.git main
git show FETCH_HEAD:scripts/update-from-upstream.sh | bash
```

It pushes the latest release to your copy, and Workers Builds deploys it. To update to something other than the latest release, put a tag or branch in `UPSTREAM_REF`, such as `UPSTREAM_REF=main`, before `bash`. On a GitHub copy that has never had the workflow, it also adds the workflow, even when the copy is already up to date; GitHub refuses that push from a login that may not change workflows, so with the GitHub CLI, run `gh auth refresh -s workflow` first. If flaremail and your copy changed the same lines, it leaves the update in your working tree with conflict markers in those files, and prints the command that commits and pushes it once you have fixed them.

**Deployed from your machine** from a clone of this repository: `git pull && pnpm install && pnpm run deploy`.

## Install count

Once a day, after setup, your deployment tells the project that it exists, so its maintainer knows how many people use flaremail. It sends a random ID, made for this and kept in your D1 database, and the version you run. Nothing else: no domains, addresses, names or mail, and the request leaves from Cloudflare, not from your server or browser. It goes to a small Worker the maintainer runs at `flaremail.sakibhasan.dev`, whose code is in [apps/counter](apps/counter/README.md); the count is public at [flaremail.sakibhasan.dev/v1/count](https://flaremail.sakibhasan.dev/v1/count), and the **installs** badge at the top of this page shows the installs heard from in the last 7 days.

To turn it off, switch off **Admin → Overview → Install count**. That also removes your install from the count.

## Develop

Requirements: Node.js 22+, pnpm, and Go 1.25+ for the proxy.

```sh
pnpm install
pnpm --filter @flaremail/worker db:migrate:local
pnpm dev
```

`pnpm dev` starts the Worker on http://localhost:8787 and the web inbox on http://localhost:5173. Locally, `localhost` is the web hostname and you are signed in as `owner@example.com` without Access (`DEV_AUTH_EMAIL`, which only works on `localhost`). `127.0.0.1:8787` acts as the API hostname.

To try setup (onboarding) from the start, run `pnpm dev:setup`. It builds the web inbox and starts a second Worker on http://localhost:8788 with an empty database of its own, pointed at a stand-in for the Cloudflare API ([scripts/dev-cloudflare.mjs](scripts/dev-cloudflare.mjs)) that logs what setup would change in a real account; nothing reaches Cloudflare. Paste `local-setup-token` as the token, pick the zone `flaremail.localhost`, and keep `owner@example.com` as your sign-in address. Afterwards the inbox opens at http://webmail.flaremail.localhost:8788 (browsers send names under `.localhost` to your machine). Each run starts over; `pnpm dev` and its data are left alone.

Deliver a test message to the local Worker:

```sh
curl -X POST "http://localhost:8787/cdn-cgi/handler/email?from=bob@example.org&to=alice@example.com" \
  --data-binary @message.eml
```

Messages sent locally are written as `.eml` files under `.wrangler/tmp/`.

Workers AI, which the AI features use (admins turn them on in **Admin → Mailboxes**; [docs/ai-features.md](docs/ai-features.md)), has no local version. `pnpm dev` runs the Worker with `--local`, so it needs no Cloudflare login, and every AI feature acts as if it were off. To try them, run the Worker with `pnpm --filter @flaremail/worker dev:ai` instead, signed in with `wrangler login` and with `CLOUDFLARE_ACCOUNT_ID` set when the login reaches several accounts; its model calls are made in, and billed to, that account. Search by meaning also needs `FLAREMAIL_CF_API_TOKEN` in `.dev.vars`, with Vectorize: Edit, since it makes a real Vectorize index in that account for each mailbox that turns it on; turning it off deletes the index. Tests never call Workers AI or Vectorize.

| Command | Does |
| --- | --- |
| `pnpm dev:setup` | A fresh local Worker for trying setup, with a stand-in Cloudflare API. |
| `pnpm test` | Worker tests in the Workers runtime (`apps/worker/test`) and the web inbox's unit tests. |
| `pnpm check-types` | Type-checks every package. |
| `pnpm lint` | Lints every package with oxlint (`.oxlintrc.json`). |
| `pnpm build` | Builds the web inbox into `apps/web/dist`, which the Worker serves, and the API reference into `apps/web/dist/docs`. |
| `pnpm --filter @flaremail/web dev:docs` | The API reference on Vite, while you change `packages/api/src/routes.ts`. |
| `pnpm --filter @flaremail/worker db:generate` | Writes migrations after a change to a schema (below). |
| `cd apps/proxy && go test ./...` | Proxy tests. |

Copies update to releases only (see Updating). To release, run `pnpm release 1.2.0` on a clean `main`. It sets `version` in the root `package.json`, which is how a deployment knows which release it runs, commits it and tags the commit `v1.2.0`. Then push both and publish the release with its notes: `git push origin main v1.2.0 && gh release create v1.2.0 --notes-file notes.md`. Admin's update notice reads published GitHub releases, so a tag without one updates copies without telling their owners.

### Layout

```text
apps/
  worker/   the Worker: email handler, HTTP API, mailbox Durable Object, queue consumers
    migrations/directory/   D1 migrations, from src/directory/schema.ts
    migrations/mailbox/     each mailbox object's migrations, from src/mailbox/schema.ts
  web/      the web inbox: React, TanStack Router and TanStack Query, built by Vite
    docs/   the API reference at /docs/ (Scalar), and the OpenAPI document it shows
  proxy/    IMAP, POP3 and SMTP proxy in Go, shipped as a container
  counter/  the install counter at flaremail.sakibhasan.dev, run by the maintainer; not part of a deployment
packages/
  api/      API request and response types shared by the Worker and the web inbox, and the
            list of endpoints (src/routes.ts) that the API reference is built from
docs/
  system-design.md   how and why
  api.md             HTTP API reference
scripts/
  dev-setup.mjs, dev-cloudflare.mjs   pnpm dev:setup and its stand-in Cloudflare API
  update-from-upstream.sh             updates a copy of flaremail; .github/workflows/update.yml runs it daily
  release.mjs                         pnpm release: sets the version, commits and tags a release
github/workflows/update.yml   the update workflow again, for copies: the Deploy button leaves .github out
wrangler.jsonc       the Worker's configuration, at the root so the Deploy button can build the whole workspace
```

## License

MIT
