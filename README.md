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

**Your own email, on your own domain, in your own Cloudflare account.**

flaremail gives you an inbox like Gmail's for addresses on domains you own, such as `you@yourname.com`. You set it up once, with a button, and it runs in your own Cloudflare account. Your mail is kept there and nowhere else. flaremail is free, open-source software, not a service: there is no flaremail company holding your mail, and its maker never sees your mail or your account.

**Jump to:** [What you need](#before-you-start) · [Costs](#what-it-costs) · [Set it up](#set-up-flaremail) · [Mail apps](#mail-apps) · [Updating](#updating) · [Questions](#questions) · [For developers](#for-developers)

## What you get

- **A web inbox that feels familiar.** Conversations, search, inbox tabs (Primary, Promotions, Social, Updates), labels, drafts, attachments, themes, a picture for each mailbox, and new mail that appears without reloading. You sign in with a one-time code sent to your email, so there is no password to forget.
- **Your usual mail apps, if you want them.** Apple Mail, Outlook, Thunderbird and your phone's mail app work too, through a small helper you run on a server of your own ([Mail apps](#mail-apps)).
- **Room for family or a team.** Any number of domains and mailboxes, at no cost per mailbox. Shared addresses such as `hello@` that several people read, a catch-all that takes mail for any address on a domain, and `you+anything@` addresses for sign-ups.
- **Your old mail, brought along.** Import from Gmail, Yahoo, iCloud, AOL, Fastmail, Zoho or any other account that offers IMAP, or from a file such as a Google Takeout export. Folders, labels, dates, and read and starred marks come with it.
- **Filters that sort for you.** Pick mail by its sender, recipient, subject, words or attachments, and have it go into a label or skip the Inbox, arrive already read, or get a star.
- **Control over junk.** Mail that fails Cloudflare's sender checks goes to Junk, and each mailbox keeps lists of senders to always or never accept.
- **Optional AI helpers.** Each is off until an admin turns it on for a mailbox: a spam and phishing filter, smarter inbox tabs, key details picked out of mail (sign-in codes, tracking numbers, amounts), conversation summaries, help writing replies, search by meaning, and **Ask your inbox**, which answers questions about your mail and points to the messages it used. They run on Cloudflare's Workers AI, inside your own account ([how they work](docs/ai-features.md)).
- **Tools for developers and AI agents.** An HTTP API, webhooks, and an MCP server through which an admin can connect Claude or another AI agent to a mailbox. The mail such an agent reads goes to that agent's service ([API reference](docs/api.md)).

### Where your mail goes

```mermaid
flowchart LR
  subgraph account["Your Cloudflare account"]
    routing["Email Routing"]
    flaremail["flaremail<br>keeps your mail"]
    sending["Email Sending"]
  end
  incoming["Mail sent to you"] --> routing --> flaremail
  flaremail --> sending --> outgoing["Mail you send"]
  flaremail <--> web["Web inbox<br>in your browser"]
  flaremail <--> proxy["Helper on your server<br>(optional)"] <--> apps["Mail apps"]
```

Cloudflare receives mail for your domain and hands it to flaremail, which stores it in your Cloudflare account. Mail you send leaves through Cloudflare too. No other company's service is in between, except the server you pick for mail apps, which passes mail along without keeping it.

## Videos

| [Set up flaremail](https://youtu.be/-Lu1mPS1-oQ) (4:33) | [Use it in mail apps](https://youtu.be/6AyA0c1XIKk) (2:14) |
| --- | --- |
| [![Set up flaremail, from the GitHub page to your first email](https://img.youtube.com/vi/-Lu1mPS1-oQ/maxresdefault.jpg)](https://youtu.be/-Lu1mPS1-oQ) | [![flaremail in Apple Mail, Outlook and Thunderbird](https://img.youtube.com/vi/6AyA0c1XIKk/maxresdefault.jpg)](https://youtu.be/6AyA0c1XIKk) |
| From the GitHub page to your first email: the API token, Deploy to Cloudflare, and the setup page. | Apple Mail, Outlook and Thunderbird, through the helper on a small server of yours. |

## Before you start

You need:

1. **A domain of your own**, such as `yourname.com`, that uses Cloudflare for its DNS. If you bought it somewhere else, you can [add it to Cloudflare](https://developers.cloudflare.com/dns/zone-setups/full-setup/setup/) for free and keep it registered where it is.
2. **A Cloudflare account on the Workers Paid plan**, which costs $5 a month. On the free plan, Cloudflare only sends mail to addresses you have verified with it, which rules out real use.
3. **A GitHub or GitLab account.** The Deploy button puts your own copy of flaremail there, and Cloudflare builds it from that copy.
4. **Only for mail apps:** a small Linux server with a public IP address, such as a VPS from any hosting company.

Good to know before you move mail you depend on:

- **A domain gets its mail in one place only.** If your domain receives mail somewhere today, such as Google Workspace, Microsoft 365 or Zoho, moving it to flaremail moves all of its mail, and setup asks you to remove the old provider's mail (MX) records first. Mail already in the old account stays there, and you can copy it across under **Settings → Import**.
- **Cloudflare's Email Sending is in beta**, and Cloudflare describes it as meant for transactional mail, such as receipts and sign-in codes. It has not said whether everyday person-to-person mail is acceptable use, and it does not publish the daily sending limit ([open question 8](docs/system-design.md#to-decide)). Weigh that before moving important mail.
- **It is not for newsletters or bulk mail.**
- **Outlook.com and Microsoft 365 can't be imported directly**, because Microsoft doesn't let other services sign in. Connect both accounts in a mail app and drag your folders across instead.
- **Emptying Trash deletes mail for good.** To keep a copy of your own, connect a mail app and copy your mail to your computer.

## What it costs

flaremail is free. You pay Cloudflare for what your account uses:

| What | Cost |
| --- | --- |
| Workers Paid plan | $5 a month. It includes a monthly allowance of requests and computing time that personal and small-team mail is unlikely to use up. |
| Receiving mail | Free. |
| Sending mail | 3,000 messages a month included, then $0.35 per 1,000. |
| Storing mail | The first 10 GB of messages and attachments free, then a small charge per GB a month. |
| Signing in | Free for up to 50 people. Above that, $7 per person a month. |
| AI helpers | Nothing unless an admin turns them on. Then a free daily allowance, and pay-per-use beyond it. |
| A server for mail apps | Only if you want mail apps: whatever your hosting company charges for a small server. |

These are Cloudflare's prices as of December 2026; check [Cloudflare's pricing](https://developers.cloudflare.com/workers/platform/pricing/) for today's. The [full breakdown](docs/system-design.md#103-plan-and-cost) lists each part.

## Set up flaremail

The [setup video](https://youtu.be/-Lu1mPS1-oQ) shows every step below.

### 1. Create a Cloudflare API token

A token is a key that lets flaremail set itself up in your Cloudflare account. It can do only what the permissions below allow. flaremail keeps it as a secret in your account and uses it again later, for example when you add people or domains, so leave it in place after setup.

[Open Cloudflare's token page with flaremail's permissions already ticked](https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22zone%22%2C%22type%22%3A%22read%22%7D%2C%7B%22key%22%3A%22dns%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22zone_settings%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22email_routing_rule%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22email_sending%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_routes%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22workers_scripts%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22queues%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22access_acct%22%2C%22type%22%3A%22edit%22%7D%2C%7B%22key%22%3A%22vectorize%22%2C%22type%22%3A%22edit%22%7D%5D&accountId=*&zoneId=all&name=flaremail) and create the token. **Copy it and keep it somewhere safe**, such as a password manager: you paste it twice, and Cloudflare shows it only once.

<details>
<summary>What the token is allowed to do, and how to make it by hand</summary>

<br>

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

</details>

### 2. Deploy

Click the button:

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sakibhasandev/flaremail)

Cloudflare asks you to:

- **Connect GitHub or GitLab**, where it makes your own copy of flaremail.
- **Paste the token** into `FLAREMAIL_CF_API_TOKEN`.
- **Give your account ID** as `CF_ACCOUNT_ID`: the 32 letters and numbers after `dash.cloudflare.com/` in your browser's address bar while you are in that account.

It then creates everything flaremail needs in your account (a database, storage and queues), builds flaremail, and starts it. Wait until it says it is done.

If you prefer the command line, see [deploying from your machine](CONTRIBUTING.md#deploy-from-your-machine).

### 3. Run setup

Open the address Cloudflare gave your Worker, such as `https://flaremail.your-name.workers.dev`. Anyone could find that address, so it first asks for the token again, to check that it is you. It compares the two and stores neither.

Then it asks you a few things:

- **Domain:** the domain to receive mail on.
- **You:** the address you sign in with, which must be outside that domain (your current personal address, say), and the address of your own new mailbox.
- **People:** anyone else to add, each with a mailbox of their own or a share of yours.
- **Default settings** and **Theme:** how the web inbox starts out for everyone, and what new mailboxes get.
- **Sign-in:** the web inbox's address, such as `webmail.example.com`, and a team name for Cloudflare's sign-in page if your account has none yet.
- **Mail apps** (optional): you can do this now or later; see [Mail apps](#mail-apps).

Then it sets everything up while you watch: receiving and sending for your domain, the people and their mailboxes, the web inbox's address, and the sign-in page. If a step fails, it says why, and you can run it again.

### 4. Sign in

Open your web inbox at the address you chose, such as `webmail.example.com`. Cloudflare emails a sign-in code to your sign-in address; type it in and you're in.

From now on, the `workers.dev` address is only used by mail apps and developer tools.

### 5. Turn on automatic updates

The Deploy button leaves out the part of flaremail that keeps your copy up to date, so add it once:

1. In the web inbox, open **Admin → Overview → Updates** and click **Add the update workflow**.
2. GitHub opens your copy with the file already filled in. Click **Commit changes**.

Your copy now updates itself once a day ([Updating](#updating)). On GitLab, use [Update by hand](#updating) instead.

## Using flaremail

| To | Go to |
| --- | --- |
| Add or remove people | **Admin → People** |
| Add another domain | **Admin → Domains** |
| Make mailboxes and give them more addresses | **Admin → Mailboxes** |
| Turn AI helpers on or off for a mailbox | **Admin → Mailboxes** |
| Choose what new mailboxes start with, and the theme | **Admin → Defaults** |
| Connect an AI agent to a mailbox | **Admin → AI agents** |
| Bring in mail from another account or a file | **Settings → Import** |
| Sort mail as it arrives, into labels or out of the Inbox | **Settings → Filters**, or **More → Filter messages like this** on a message |
| Always or never accept mail from a sender | **Settings → Filters → Sender lists** |
| Set up a mail app | **Settings → Mail apps** |

When you add people, flaremail updates who may sign in to match.

**Sign-in addresses.** Each person signs in with an address outside flaremail, such as their existing personal email. Don't give someone a sign-in address on one of your flaremail domains: the sign-in code would arrive in that mailbox, so anyone who can read it could sign in as them. Admin warns you if you try.

## Mail apps

Mail apps such as Apple Mail, Outlook, Thunderbird and the one on your phone need a mail server to connect to. flaremail provides one as a small helper program, called the proxy, that you run on a server of yours. It keeps no mail: it passes each request on to flaremail and forgets it ([technical details](apps/proxy/README.md)). It also doesn't send mail out to the internet itself, so the usual headaches of running a mail server (blocked port 25, reverse DNS, sending reputation) don't apply.

The [mail apps video](https://youtu.be/6AyA0c1XIKk) shows these steps.

### Set up the proxy (once, by an admin)

Do this on setup's **Mail apps** page, or later under **Admin → Mail apps**:

1. **Enter the server's public IP address.** flaremail gives the server a name such as `mail.example.com`, with a DNS-only record.
2. **Run the command it shows on the server**, as root. Connect to the server (over SSH, or through your hosting company's web console) and paste it. It looks like this:

   ```sh
   curl -fsSL https://flaremail.you.workers.dev/proxy/install.sh | sudo sh
   ```

   It installs Docker if needed, builds the proxy from your own flaremail copy, and starts it. If your hosting company has a firewall of its own, open ports **80, 993, 995, 465 and 587** there. Port 80 is used to get a free security certificate from Let's Encrypt.
3. **Click Test the proxy.** flaremail connects to it the way a mail app would, on every port, and checks the certificate and the connection back to flaremail.

If flaremail can't add the DNS record (Admin tells you when it has no token to do it with), add a **DNS-only** (grey cloud) A record for the server's name yourself in Cloudflare DNS, then run the command above.

Later, when an update changes the proxy, **Admin → Mail apps** offers **Update proxy**. Click it and the server updates itself; you don't need to sign in to it.

### Add your account to a mail app (each person)

1. In the web inbox, open **Settings → Mail apps** and create an app password. Use it only in the mail app.
2. Add an account in your mail app and choose manual or advanced setup:

| Setting | Value |
| --- | --- |
| Username | Your full email address, such as `you@example.com` |
| Password | The app password from step 1 |
| Incoming server | The proxy's name, such as `mail.example.com`. IMAP on port 993 with SSL/TLS (or POP3 on port 995 with SSL/TLS) |
| Outgoing server | The same name. SMTP on port 465 with SSL/TLS (or port 587 with STARTTLS) |

Everyone on every domain uses the same server name. The address you log in with picks the mailbox.

## Updating

New versions of flaremail come out as releases, such as `v1.2.0`. Once your copy has its update workflow ([step 5 of setup](#5-turn-on-automatic-updates)), it updates itself:

- **Once a day**, the workflow brings the latest release into your copy, and Cloudflare deploys it. Only full releases are taken, never unfinished work or pre-releases such as `v1.2.0-rc.1`. Your data is upgraded along the way.
- **To update right away**, open your copy on GitHub, go to **Actions → Update flaremail** and click **Run workflow**. To stop automatic updates, disable the workflow there.
- **Admin tells you** when a release is out, and **Admin → Overview** shows which version you run. If your copy hasn't taken a release two days after it came out, Admin says why and how to fix it. Checking for releases sends nothing about your deployment: it reads [flaremail's public releases feed](https://github.com/sakibhasandev/flaremail/releases.atom) and looks on GitHub for the workflow in your copy. flaremail can't see into a private copy, so there it can only say the workflow may be missing.
- **GitHub pauses scheduled workflows** in a public repository after 60 days without activity. If that happens, turn the workflow back on under **Actions**.
- **Your own changes are kept.** If you changed something in your copy and flaremail changed the same lines, the workflow stops, names the files, and changes nothing. Update by hand, below, to combine the two.
- **If the update changed the proxy**, **Admin → Mail apps** offers **Update proxy**.

<details>
<summary>More detail on updates</summary>

<br>

- flaremail learns your copy's GitHub address when Cloudflare builds it. If it couldn't, Admin asks you to paste it.
- The **Add the update workflow** button writes the same file as `github/workflows/update.yml`, which the Deploy button does copy.
- The workflow leaves everything in your copy's `.github` folder as it is, its own file included. When flaremail changes that file, the run says so; copy `github/workflows/update.yml`, which the update brings, over `.github/workflows/update.yml`.
- The Deploy button's copy is not a GitHub fork, so GitHub's **Sync fork** and `git pull` don't work on it.
- **Deployments made before 2026-12-08** can't take later versions, because that version changed how mail and settings are stored. The deploy stops with an explanation and changes nothing. Stay on the version you have, or deploy flaremail again into a new database and mailboxes; mail is not carried over.

</details>

<details>
<summary>Update by hand</summary>

<br>

Use this for a GitHub copy without the workflow (it has no `.github/workflows/update.yml`), a copy on GitLab, or after the workflow stopped because you and flaremail changed the same lines. You need git and a terminal:

```sh
git clone <your copy's URL> flaremail && cd flaremail
git fetch https://github.com/sakibhasandev/flaremail.git main
git show FETCH_HEAD:scripts/update-from-upstream.sh | bash
```

It pushes the latest release to your copy, and Cloudflare deploys it.

- To update to something other than the latest release, put a tag or branch in `UPSTREAM_REF` before `bash`, such as `UPSTREAM_REF=main bash`.
- On a GitHub copy that has never had the workflow, it adds the workflow too, even when the copy is already up to date.
- When an update adds or changes a workflow file, GitHub refuses the push from a login that may not change workflows. With the GitHub CLI, run `gh auth refresh -s workflow` first.
- If flaremail and your copy changed the same lines, it leaves the update in your working folder with conflict markers in those files, and prints the command that commits and pushes it once you have fixed them.

**Deployed from your machine** instead, from a clone of this repository: `git pull && pnpm install && pnpm run deploy`.

</details>

## If something goes wrong

- **A setup step failed.** The step says why. Fix what it names, such as a missing token permission or an old MX record, and run the step again.
- **Mail apps can't connect.** Click **Test the proxy** under **Admin → Mail apps**; it says which port or check fails. Most often a firewall at the hosting company is blocking a port, or the server's DNS record is proxied (orange cloud) instead of DNS-only (grey cloud).
- **You lost the token.** Create a new one (step 1), then replace the Worker's `FLAREMAIL_CF_API_TOKEN` secret: in the Cloudflare dashboard, open the flaremail Worker's **Settings**, under **Variables and Secrets**.
- **Nobody can sign in.** Setup keeps what it chose in flaremail's database, and the Worker's own variables take precedence over it. So you can always fix sign-in from the Cloudflare dashboard: set `WEB_HOSTNAME`, `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD` under the Worker's **Variables and Secrets**, and `OWNER_EMAIL` to let a new owner sign in.
- **You want to run setup again.** Run this SQL in the console of the `flaremail` D1 database in the Cloudflare dashboard, then open the `workers.dev` address:

  ```sql
  DELETE FROM settings WHERE key = 'setup_completed_at'
  ```

  Or from a clone, with Wrangler: `npx wrangler d1 execute flaremail --remote --command "DELETE FROM settings WHERE key = 'setup_completed_at'"`.
- **Mail only reaches some addresses.** Check that your account is on the Workers Paid plan. On the free plan, Cloudflare only sends to verified addresses.
- **Something else.** Search the [issues](https://github.com/sakibhasandev/flaremail/issues), or open a new one and say what you did and what you saw. Leave out tokens, passwords and private addresses.

## Privacy

- **Your mail and your people's details stay in your Cloudflare account.** Cloudflare runs that account and handles your mail as any mail provider would. flaremail's maker runs no server that sees your mail.
- **AI helpers** run on Workers AI in your own account, and only for mailboxes where an admin turned them on. Cloudflare says it does not train models on what Workers AI processes ([details](docs/ai-features.md#1-rules-every-ai-feature-follows)).
- **AI agents** are the one exception: if an admin connects an outside agent to a mailbox, the mail that agent reads goes to the agent's service.
- **The proxy** for mail apps stores no mail, only its security certificate.
- **Release checks** read GitHub's public pages and send nothing about you.

### Install count

Once a day, after setup, your deployment tells the project that it exists, so its maintainer knows how many people use flaremail. It sends a random ID, made for this and kept in your database, and the version you run. Nothing else: no domains, addresses, names or mail, and the request leaves from Cloudflare, not from your server or browser. It goes to a small Worker the maintainer runs at `flaremail.sakibhasan.dev`, whose code is in [apps/counter](apps/counter/README.md). The count is public at [flaremail.sakibhasan.dev/v1/count](https://flaremail.sakibhasan.dev/v1/count), and the **installs** badge at the top of this page shows the installs heard from in the last 7 days.

To turn it off, switch off **Admin → Overview → Install count**. That also removes your install from the count.

## Questions

**Can I use flaremail with my Gmail or Outlook address?**
No. flaremail works with domains you own, such as `yourname.com`. You can bring your Gmail or other mail into it with **Settings → Import**.

**Is it really free?**
The software is, under the MIT license. Cloudflare charges for the plan and for what your account uses; see [What it costs](#what-it-costs).

**Do I need a server?**
Only to use mail apps. The web inbox, the AI helpers and everything else run on Cloudflare.

**Can several people use one deployment?**
Yes. Add them under **Admin → People**, each with a mailbox of their own or a share of another. Sign-in is free for up to 50 people.

**What if I stop using flaremail?**
Connect a mail app and copy your mail out before you go. Then point your domain's mail at another provider. Your mail lives in your Cloudflare account, so nothing depends on the flaremail project still existing.

## For developers

Want to build on flaremail, or help improve it?

- [CONTRIBUTING.md](CONTRIBUTING.md): running flaremail on your computer, tests, how the code is laid out, and how to send changes.
- [docs/api.md](docs/api.md): the HTTP API, webhooks and the MCP server.
- [docs/system-design.md](docs/system-design.md): how it fits together, and why.
- [docs/ai-features.md](docs/ai-features.md): the AI features, built and planned.
- [apps/proxy/README.md](apps/proxy/README.md): the proxy's settings and running it by hand.

## License

MIT. See [LICENSE](LICENSE).
