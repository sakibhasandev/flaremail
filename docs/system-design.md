# flaremail system design

**Status:** written as a proposed design on 2026-12-07, and built since. Where what was built differs from the proposal, the text says so (*As built*).

Statements about Cloudflare were checked against Cloudflare's documentation on that date. Email Sending and inbound TCP for Workers were in beta then, so check [section 11](#11-cloudflare-limits-that-shape-the-design) again before relying on a limit. Points that still need a test or a decision are listed in [section 12](#12-open-questions).

## 1. What flaremail is

flaremail is an open-source email system that you deploy to your own Cloudflare account with one click. It gives you mailboxes on your own domains, a web inbox, access from ordinary mail apps over IMAP, POP3 and SMTP, and an HTTP API for other applications.

Cloudflare can already receive mail for a domain (Email Routing) and send mail (Email Sending). It has no mailboxes, though: nowhere to keep messages, and no IMAP or POP3 for mail apps to connect to. flaremail is that missing layer. Cloudflare moves the mail. flaremail stores it, organizes it into mailboxes and serves it.

Terms used in this document:

- **Deployment:** one installation of flaremail in one Cloudflare account.
- **Owner:** the person who deployed it and administers it.
- **Worker:** the flaremail Cloudflare Worker, which holds almost all of the logic.
- **Proxy:** a small separate program that lets mail apps reach the Worker.
- **Access:** Cloudflare Access, part of Cloudflare Zero Trust. It signs people in to the web inbox.
- **Zone:** Cloudflare's name for a domain managed in a Cloudflare account, together with its subdomains.

## 2. Goals and non-goals

Goals:

- One deployment serves many domains and many mailboxes.
- All mail and user data stay inside the owner's Cloudflare account. There is no central flaremail service for mail or people, and the proxy stores nothing. The one central service is the install counter, which holds a random ID and a version per deployment, and which the owner can turn off ([section 10.6](#106-install-count)).
- The web inbox, mail apps and the HTTP API all work on the same mail.
- Creating a mailbox or an alias changes flaremail's own database only, never Cloudflare configuration.
- There is no cost per mailbox.

Non-goals:

- Acting as a mail server towards the internet. flaremail never exchanges mail with other mail servers. Cloudflare does that in both directions. Importing mail reads an old account over IMAP, as a mail app would, and does not change this.
- Domains that are outside the owner's Cloudflare account or that do not use Cloudflare DNS.
- Bulk or marketing email.
- Running the proxy on Cloudflare. That is not practical today, as [section 7.6](#76-why-the-proxy-is-not-on-cloudflare) explains.

## 3. Architecture

```text
  a.com     b.com     c.com       domains in the owner's Cloudflare account
    │         │         │         MX → Email Routing → rule: send to Worker
    └─────────┼─────────┘
              ▼
     ┌──────────────────┐ ──► Directory (D1): domains, addresses, users, keys
     │ flaremail Worker │ ──► Mailbox object (Durable Object), one per mailbox
     │                  │ ──► Message store (R2): raw messages
     │                  │ ──► Email Sending: outgoing mail
     │                  │ ──► Queues: webhooks, delivery events
     └──────────────────┘ ──► Import objects (Durable Objects) ──► other providers' IMAP servers
        ▲     ▲     ▲
        │     │     └── Proxy (IMAP, POP3, SMTP) ◄── mail apps
        │     └──────── HTTP API                 ◄── other applications
        └────────────── Web inbox ◄── Access     ◄── browsers
```

| Part           | Runs on                                       | Job                                                                                                                         |
| -------------- | --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Worker         | Cloudflare Workers                            | Receives mail from Email Routing, serves the HTTP API and the web inbox, sends through Email Sending, and processes queues. |
| Directory      | D1                                            | Knows the domains, addresses, mailboxes, users and credentials.                                                             |
| Mailbox object | Durable Objects, one per mailbox              | Holds one mailbox's folders, message index and search index, and notifies connected clients.                                |
| Message store  | R2                                            | Holds every message as the exact bytes received or sent.                                                                    |
| Queues         | Cloudflare Queues                             | Carry webhook deliveries and the delivery events that Email Sending reports.                                                |
| Import object  | Durable Objects, one per import               | Signs in to an old account at another provider over IMAP and copies its mail into a mailbox ([section 5.7](#57-importing-mail)). |
| Web inbox      | Static files served by the Worker             | A browser client of the HTTP API.                                                                                           |
| Access         | Cloudflare Zero Trust                         | Signs people in to the web inbox. flaremail keeps no passwords.                                                             |
| Proxy          | A Docker container on a server the owner runs | Translates IMAP, POP3 and SMTP into HTTP API calls. Stores nothing.                                                         |

Only one part of the Worker's code knows that it runs on Cloudflare. The rest is a package of its own, `packages/core`, and reaches storage, queues, sending, sign-in, AI and the mailbox objects through a set of interfaces, the platform (`packages/core/src/platform`). `apps/worker/src/cloudflare` implements them with the services above. Cloudflare is the only platform flaremail ships with, and this document describes flaremail as it runs there. The separation keeps another one possible, such as a server of the owner's own, without a second copy of the mail logic. The tests run flaremail on a small second platform, in Node with SQLite in memory, to keep the separation real.

The one-click deploy creates the Worker and its storage. The owner then gives the Worker its two hostnames and puts Access in front of the web inbox ([section 10.2](#102-first-run-setup)). A deployment works without the proxy. It is needed only for mail apps.

## 4. Data model

### 4.1 Concepts

| Concept      | Meaning                                                                                                                                                                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Domain       | A domain in the owner's Cloudflare account that flaremail has set up to receive and send mail. A subdomain counts as its own domain.                                                                                                                     |
| Mailbox      | Where mail is stored. A mailbox has its own ID that never changes, so addresses can be added, renamed or removed without moving mail.                                                                                                                    |
| Address      | `name@domain`, pointing at one or more mailboxes. This one concept covers a mailbox's main address, aliases (including aliases on other domains), shared addresses such as `support@` that feed several mailboxes, and an optional catch-all per domain. |
| User         | A person who signs in to the web inbox through Access, known by the email address that Access reports. A user can open several mailboxes, and a shared mailbox can have several users. Roles are owner, domain administrator and member.                 |
| App password | A generated password that lets one mail app open one mailbox through the proxy.                                                                                                                                                                          |
| API key      | A generated key for other applications, limited to the whole deployment, one domain or one mailbox.                                                                                                                                                      |

### 4.2 Directory (D1)

The directory is a single D1 database. It is small, and it is read far more often than it is written. The Worker reads and writes it with [Drizzle ORM](https://orm.drizzle.team), from the schema in `packages/core/src/directory/schema.ts`; drizzle-kit writes its migrations to `apps/worker/migrations/directory`, and the deploy script applies them with Wrangler.

| Table             | Main columns                                                          | Notes                                                                              |
| ----------------- | --------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `domains`         | `id`, `name`, `zone_id`, `status`, `catch_all_mailbox_id`             | One row per mail domain.                                                           |
| `mailboxes`       | `id`, `display_name`, `status`, `quota_bytes`, `picture`              | The mail itself is not stored here. `picture` names a file in R2 ([4.4](#44-message-store-r2)). |
| `addresses`       | `id`, `local_part`, `domain_id`                                       | Unique on `local_part` plus `domain_id`.                                           |
| `address_targets` | `address_id`, `mailbox_id`                                            | One address can feed several mailboxes.                                            |
| `users`           | `id`, `email`, `role`, `last_sign_in_at`                              | `email` is the address the person signs in to Access with. There are no passwords. |
| `mailbox_access`  | `user_id`, `mailbox_id`                                               | Which users may open which mailboxes.                                              |
| `domain_admins`   | `user_id`, `domain_id`                                                |                                                                                    |
| `app_passwords`   | `id`, `user_id`, `mailbox_id`, `label`, `secret_hash`, `last_used_at` |                                                                                    |
| `api_keys`        | `id`, `label`, `secret_hash`, `scope_type`, `scope_id`, `permissions` |                                                                                    |
| `webhooks`        | `id`, `scope_type`, `scope_id`, `url`, `signing_secret`, `events`     |                                                                                    |
| `imports`         | `id`, `mailbox_id`, `account`, `host`, `status`, `job`                | Each import's progress, as its import object last reported it. No password.        |

### 4.3 Mailbox object (Durable Object)

Every mailbox has its own Durable Object with its own SQLite database. The Worker reaches it by mailbox ID (`getByName(mailboxId)`), never by email address.

Reasons for one object per mailbox instead of one shared database:

- **Isolation.** A query for one mailbox cannot read another mailbox's data, because that data is in a different database.
- **No shared ceiling.** Each object can hold 10 GB, and it holds only the index. Message bodies are in R2. The number of objects is not limited on the Workers Paid plan.
- **Ordering.** An object applies one write at a time. IMAP needs message numbers that only ever increase, and this provides them without locks.
- **Live updates.** The object holds the open WebSockets for its mailbox and tells them when something changes. Idle sockets hibernate and are not billed for duration.
- **Cost.** An object that is never used costs nothing.

Cloudflare's [agentic-inbox](https://github.com/cloudflare/agentic-inbox) reference app uses the same layout.

| Table        | Holds                                                                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `folders`    | Name, special role (inbox, sent, drafts, trash, junk, archive), `uid_validity`, `uid_next`.                                                                   |
| `messages`   | Folder, `uid`, `modseq`, flags, received time, size, R2 key, header block, MIME structure, thread, and summary fields (sender, recipients, subject, snippet). |
| `search`     | Full-text index (SQLite FTS5) over sender, recipients, subject and body text.                                                                                 |
| `outbound`   | Messages sent from this mailbox: Cloudflare's message ID, recipients, delivery status.                                                                        |
| `deliveries` | Keys of incoming messages already stored, so a retried delivery is not stored twice.                                                                          |
| `imported`   | Keys of imported messages (account, folder and UID; Gmail's message ID; or a hash of a file's message), kept for good, so an import run again copies only what is new. |
| `filter_rules` | The mailbox's filters, in the order they apply: what each matches and does.                                                                                  |
| `meta`       | The mailbox's change counter, storage used, sends counted today.                                                                                              |

**Message IDs.** Every message has an ID such as `msg_3k9…`, random, like mailbox and domain IDs. It is what the API, the web inbox's addresses and webhooks use, and it stays the same when the message moves between folders. A conversation's `thread_id` is the ID of the message that started it.

**Message numbering.** IMAP identifies a message by a UID that is unique within its folder and never reused. Each folder keeps `uid_next`, and a message takes that number when it enters the folder. Moving a message to another folder gives it a new UID there. `uid_validity` is fixed when the folder is created and tells mail apps that the UIDs they have cached are still valid.

**Change counter.** The mailbox keeps one counter, `modseq`, that goes up on every change and is stamped on the row that changed. Any client can ask what changed since a given value. The web inbox and the API use this to sync, and IMAP clients get it through the CONDSTORE and QRESYNC extensions. A message that leaves a folder leaves a record of its UID and the counter's value, kept for 30 days, so a client can also learn what was removed since it last synced.

**Headers and structure in the index.** The header block and the MIME structure of each message are extracted once, when the message is stored, and kept in the index. Listing or syncing a folder therefore never reads R2. R2 is read only when a client asks for a body or an attachment.

**Schema changes.** The object uses Drizzle ORM too, with the schema in `packages/core/src/mailbox/schema.ts`. drizzle-kit writes its migrations to `packages/core/migrations/mailbox`, which the Worker bundles. Each object records the migrations it has applied and applies the rest the first time it runs after a new deploy. Drizzle cannot declare the FTS5 `search` table, so a hand-written migration creates it.

### 4.4 Message store (R2)

One R2 bucket holds every message as the exact bytes that were received or sent, under `mailboxes/<mailbox_id>/<object_id>`.

- A message delivered to several mailboxes is written once per mailbox, so deleting a mailbox means deleting its prefix.
- Copying a message to another folder adds an index row that points at the same object. The object is deleted when the last row that points at it is removed.
- The web inbox and the API get bodies and attachments by parsing the raw message when they are asked for, so there is one copy of every message. If parsing large messages on every read turns out to be slow, a parsed copy can be cached next to the raw one.

The same bucket holds mailboxes' pictures, under `pictures/<mailbox_id>/<picture_id>`. They have a prefix of their own because the daily sweep deletes every file under `mailboxes/` that no message points at. A new picture gets a new ID, so browsers can keep the ones they have, and the old file is deleted.

## 5. Mail flows

### 5.1 Receiving

1. The sending server delivers the message to Cloudflare, because the domain's MX records point at Email Routing. Cloudflare rejects mail that fails both SPF and DKIM, mail that fails the sending domain's DMARC policy, and mail from block-listed IP addresses. It records its results in an `Authentication-Results` header.
2. The domain's routing rule hands the message to the Worker's `email()` handler. The handler runs once for each recipient, so a message to three flaremail addresses arrives as three calls.
3. The Worker lowercases the recipient, ignores a `+tag` suffix, and looks the address up in the directory. If the address is unknown, the message goes to the domain's catch-all mailbox when one is set. Otherwise the Worker calls `setReject`, and the sender gets a permanent failure.
4. The Worker reads the raw message once (the stream can be read only once), extracts the header block, MIME structure and search text, and writes the raw message to R2 for each target mailbox.
5. The Worker calls `deliver()` on each target mailbox object. In one transaction the object assigns the next UID in the inbox or junk folder, writes the index row, applies the mailbox's filters to mail that is not junk ([section 5.6](#56-filters)) and updates its counters. The call is keyed on the mailbox and a hash of the message's `Message-ID`, `From`, `Date` and `Subject` fields and its body, so a delivery that the sending server retries, or a message addressed to two of a mailbox's addresses, is stored once; the trace fields that Email Routing adds differ between such deliveries and are left out. The `Message-ID` alone is not enough: anyone who can guess one, such as a notification's, could send their own message under it first, and the real one would be dropped as a duplicate. A message without a `Message-ID` is keyed on a hash of all its bytes instead, trace fields included, so a device that sends the same alert again, with nothing else to tell the two apart, is not dropped. Keys are kept for 14 days.
6. If anything fails before the index row is written, the handler throws. Cloudflare then answers with a temporary failure, and the sending server retries later. When the address feeds several mailboxes, each is tried before the handler throws, so one that keeps failing does not keep the message from the others. An R2 object with no index row is harmless and is removed by a periodic sweep.
7. The mailbox object tells connected clients about the new message, and the Worker puts a `message.received` event on a queue for webhooks. This work goes through a queue and not `ctx.waitUntil()`, because Cloudflare's documentation warns that `waitUntil` work can delay the reply to the sending server.

A mailbox that is over its quota rejects new mail with a permanent "mailbox full" failure.

### 5.2 Reading

The web inbox, the proxy and other applications all read through the same HTTP API on the Worker ([section 8](#8-http-api)). The Worker checks the credential, works out which mailboxes it may open, and calls the mailbox object. Lists, flags, headers and search results come from the object's index. Bodies and attachments are streamed from R2.

### 5.3 Sending

Mail can be sent from three places: the web inbox, the HTTP API, and a mail app through the proxy's SMTP service. All three end at the same send endpoint on the Worker.

1. **Authorize.** The From address must be an address that points at the mailbox the caller is signed in to. An API key can send only within its scope.
2. **Limit.** Each mailbox has a daily send limit, counted in its mailbox object. Cloudflare's own daily sending quota is shared by the whole account, so one mailbox must not be able to use it up.
3. **Prepare.** A message written in the web inbox or sent as JSON is passed to Email Sending as fields. A message that arrives already composed, from a mail app or as raw MIME through the API, is sent as raw MIME so that it goes out as written. The Worker removes its `Bcc` header and any header that Email Sending refuses, and checks that `From` and `Message-ID` are present. It refuses a message with two of a field that RFC 5322 allows once (`From`, `Sender`, `Reply-To`, `To`, `Cc`, `Subject`, `Date`, `Message-ID`), because only the first `From` is checked against the mailbox.
4. **Send.** The Worker calls the Email Sending binding. Cloudflare signs the message for the domain and delivers it. A message can have at most 50 recipients and be at most 25 MiB. When raw MIME goes through the binding, one call per recipient, a recipient that Email Sending refuses does not stop the others; the message counts as sent, the refused recipients are reported as dropped and recorded as failed, and the sender gets a delivery-failure notice for each, as for a bounce.
5. **Record.** The mailbox object stores Cloudflare's message ID, the recipients and a status in `outbound`, so that later delivery events can be matched to the message.
6. **Keep a copy.** Sends from the web inbox and the API are saved to the Sent folder by the Worker. Sends from a mail app are not, because mail apps save their own copy to Sent over IMAP, and a second copy would be a duplicate.

### 5.4 Delivery results and bounces

Email Sending reports what happened to each message as events: delivered, deferred, bounced, failed, rejected and complained. Each sending domain has an event subscription that puts these events on a queue. The Worker reads the queue, finds the mailbox from the sender address, updates the `outbound` row and triggers webhooks. An event can arrive before the mailbox has recorded the send, so one that no mailbox of the sender address knows is brought back for five minutes before it is dropped. For a bounce or a failure it also puts a delivery-failure notice in the sender's inbox, so that a person using a mail app sees that the message did not arrive. The notice is stored with a delivery key for the message and recipient, so an event that is handled again, after a failure part way, still produces it, and only once.

flaremail changes two Email Sending settings on every domain it sets up:

- **Drop suppressed recipients** is turned on. Cloudflare keeps a list of addresses that bounced or complained. By default, a message with one such recipient fails for all of its recipients. With this setting on, the others are delivered, and flaremail reports the ones that were dropped.
- **Email preview** is turned off. It is on by default for new sending domains and keeps a preview of each message in Cloudflare's logs for about seven days, which a mailbox product should not do.

### 5.5 Junk mail

Cloudflare filters incoming mail by authentication and IP block lists. Its documentation describes no filtering by content. The first version of flaremail decides what is junk from two things: the `Authentication-Results` header that Cloudflare adds, and each mailbox's lists of blocked and allowed senders. A message judged to be junk is stored in the Junk folder. It is never rejected for that reason. An allowed sender overrides a failed SPF check, but not a failed DMARC check: the list names a sender, and a DMARC failure says the mail is not from that sender's domain.

Cloudflare's guidance is to read only the first `Authentication-Results` header in the raw message and to check that it names `mx.cloudflare.net`, because a sender can add fake ones below it.

Authentication and sender lists do not catch spam from a domain the spammer owns and has set up properly. For that, an admin can turn on the spam filter for a mailbox (**Admin → Mailboxes**, or `ai` in `PATCH /v1/mailboxes/{mailbox}`), which asks Workers AI in the deployment's own account about mail from senders the mailbox does not know ([ai-features.md, section 4.1](ai-features.md#41-spam-and-phishing-filter)). The email handler asks each target mailbox with the filter on whether a delivery needs checking: not when a sender list or failed authentication already decides it, when the mailbox has sent mail to the sender (its `outbound_recipients`, or recipients of mail in Sent, through the search index), when it replies to mail the mailbox sent to the sender or to someone at the sender's own domain, or when it is a retry. The model is then asked once (`@cf/cloudflare/clef-flash`, one choice question, at most 8 seconds) however many mailboxes want the answer, and each `deliver()` applies it only where neither a sender list nor authentication decided: below 0.2 for `legitimate` the message goes to Junk with `$Junk` (and `$Phishing`), from 0.2 to 0.5 it stays in the Inbox with a warning. The answer is kept in the message's `ai` column and sent with `message.received`. When Workers AI fails, the message is delivered as if the filter were off. The model can only add caution: it never takes mail out of Junk, and an allowed sender reaches the Inbox whatever it says. While the filter is on, mail people move into or out of Junk is kept, with its embedding, as examples for the filter to learn from ([section 4.2](ai-features.md#42-learning-from-report-spam-and-not-junk)); the filter does not use them yet.

Smart tabs, a second switch, ask the same call a second question when the header rules leave a message from a stranger in Primary: which inbox tab it belongs in. The message goes in that tab when the model gives it 0.8 or more ([section 4.3](ai-features.md#43-smarter-inbox-tabs)).

Key details, a third, look for a sign-in code, a tracking number and an amount as the message arrives: with patterns, and for mail from strangers that the patterns leave short, with `@cf/cloudflare/clairic-flash` beside the classifier's call. What is found is kept in the message's `ai` column, unless the message goes to Junk or gets a warning ([section 4.4](ai-features.md#44-key-details)).

### 5.6 Filters

Each mailbox has a list of filters: conditions on the sender, recipients, subject, words and attachments, and what to do with mail that matches, which is to store it in another folder, choose its inbox tab, mark it read or star it (`packages/core/src/mailbox/filter-rules.ts`, **Settings → Filters**). They run in `deliver()`, for mail that Junk's rules and the spam filter let into the Inbox. They use no AI and are always on.

- **One meaning.** A filter's conditions become one SQL condition over the message's index row and its full-text entry. The same condition is asked of a message that just arrived, of the mail already here to count what a filter would match, and of that mail again when the person applies the filter to it.
- **On arrival.** The message is stored in the Inbox first, since the condition needs its full-text entry, and moved in the same transaction. No client can see it in the Inbox, so no removal record is written; the Inbox only skips one UID, which IMAP allows.
- **Several that match.** All of them apply, in list order. A message is in one folder, unlike a Gmail message with its labels, so where filters disagree the first decides.
- **Exact where it matters.** Addresses and domains are compared whole, and words match whole words, not the start of longer ones as in search: a search shows a wrong match, but a filter acts on it.
- **Failing open.** A filter that cannot be read is skipped and logged, and one whose folder was deleted leaves mail in the Inbox. Neither stops a delivery.
- **Mail already here.** Applying a filter covers the Inbox and Archive. Mail in other folders was put there by someone, so it stays.

Filters cannot forward mail to outside addresses ([open question 12](#12-open-questions)).

### 5.7 Importing mail

People moving to flaremail bring their old mail in one of two ways. Both run inside the owner's Cloudflare account, so the old account's password and mail pass through no other service.

**From an account, over IMAP.** A Worker can open outgoing TCP connections (`connect()`, with TLS or STARTTLS), so the Worker itself signs in to the old provider as a mail app would. The person picks the provider (Gmail, Yahoo, AOL, iCloud, Fastmail, Zoho, or any IMAP server) and enters an app password.

1. `POST …/imports` signs in once, so a wrong password is reported at once. It then creates an import object, a Durable Object of its own keyed by import ID, which keeps the settings, the password and its place in each folder, and records the job in the directory's `imports` table.
2. The object works from its alarm, in runs of up to a minute or 150 MB. Each run signs in, imports, saves its place and schedules the next run a second later. Every save also updates the directory row, which the web inbox polls for progress.
3. The first run decides which folders to read. Gmail is read from All Mail only, with each message's labels (`X-GM-LABELS`), because its label folders would repeat the same mail; the labels choose the one flaremail folder each message goes to (Spam, Trash, Drafts, Sent, Inbox, the first label of the person's own, otherwise Archive). Other providers' folders are matched to flaremail's role folders by their `SPECIAL-USE` attributes, then by common names, and the rest keep their names. Virtual folders (`\All`, `\Flagged`) are skipped; Spam and Trash are skipped, with the folders inside them, unless the person asks for them. A folder the provider refuses to open is left out and named in the import's summary, and the import goes on.
4. In each folder the object reads read-only (`EXAMINE`, `BODY.PEEK`), so nothing changes at the old provider. It asks for UIDs above the last one it finished, fetches flags, dates and `Message-ID` for 200 at a time, and asks the mailbox object which of them it already has. It downloads the rest in groups of up to 25 messages or 8 MB, parses them, writes them to R2, and stores each group in one mailbox transaction (`importMessages`) that assigns UIDs, keeps the read, answered, starred and draft flags, checks the quota and notifies connected clients once. If a group cannot be stored, its messages are stored one at a time, and one that fails alone while the mailbox otherwise answers is skipped and counted. The R2 objects of messages that were not stored are deleted only when no message points at them: a group whose answer was lost may have been stored, and then its messages come back as duplicates.

Imported mail is stored quietly: no webhooks, no Junk check, no sender lists, no filters. Messages keep the date the old provider received them. Messages over 25 MiB, and any that cannot be read as a message, are skipped and counted.

**From a file.** The web inbox reads an `.mbox` export (Google Takeout, Apple Mail, Thunderbird) or `.eml` files in the browser, one message at a time, so a file of many gigabytes is never held in memory. It undoes mboxrd's `>From` escaping, takes each message's date from its `From ` line, and uploads four messages at a time to `POST …/imports/messages`. Messages from Takeout carry their Gmail labels (`X-Gmail-Labels`) and are placed by them as above; read and starred state come from those labels or from Thunderbird's and mbox's status headers. The browser remembers how far it got in each file, so an interrupted upload continues where it stopped.

**Duplicates.** The mailbox object records a key for every imported message in its `imported` table: the account, folder, UIDVALIDITY and UID, Gmail's message ID, or a hash of a file's message. A message is also a duplicate when one with the same `Message-ID` is already in the folder it would go to, which catches mail that was forwarded to flaremail before the move and a provider that resets its UIDs. Running an import again therefore copies only what is new.

**Failures.** A refused sign-in or a full mailbox stops the import. A provider that limits downloads, as Gmail does per day, pauses it for an hour; after two days of such pauses with nothing copied, the import stops. Other failures retry after 1, 2, 5, 15, 30 and 60 minutes, then stop the import; a run that copied mail before it failed starts that count again. A run that ends without saving, for example because one message used up the run's CPU or memory, is noticed by the next run, which then goes one message at a time; after three such runs it skips that message, and saves its place at once so the runs after it start from there. An import that is stopped or finished deletes its object's storage, password included; the directory keeps its summary.

**Microsoft.** Outlook.com and Microsoft 365 do not accept password sign-in from other services, and OAuth would need an application registered with Microsoft. The first version leaves them out and tells people to drag their folders across in a mail app connected to both accounts.

*Not yet tested:* sign-in, error reporting and STARTTLS were checked against Gmail, Yahoo, iCloud and GMX with made-up accounts, and the import itself against a simulated IMAP server. A full import from a real account, including Gmail's download limit on a large mailbox, has not been run.

## 6. Domains

### 6.1 Adding a domain

The owner picks a domain in the admin screen. The Worker then calls the Cloudflare API with a token that the owner supplied during setup:

1. Check that the domain is in this account, uses Cloudflare DNS, and has no MX records that point elsewhere. Email Routing needs sole control of the domain's MX records and refuses to turn on otherwise.
2. Turn on Email Routing. Cloudflare adds and locks the MX, SPF and DKIM records.
3. Set the domain's catch-all rule to send to the Worker.
4. Delete the domain's routing rules from before flaremail: rules for its addresses that forward mail, drop it or send it to another Worker. Cloudflare runs them ahead of the catch-all, so they would keep that mail from flaremail. Rules that send to this Worker, and rules for the zone's other domains, stay. This runs only once step 3 has worked, and the domain check lists the rules beforehand. A subdomain has no catch-all, so there mail to a removed rule's address is refused until the address is added to flaremail.
5. Turn on Email Sending. Cloudflare adds bounce-handling records on `cf-bounce.<domain>`, a DKIM key, and a DMARC record (`p=reject`) if the domain has none.
6. Apply the two sending settings from [section 5.4](#54-delivery-results-and-bounces) and create the event subscription.
7. Add the domain to the directory.

Two things need the owner's attention, and the admin screen shows them:

- If the domain already has an SPF record, Cloudflare does not merge its entry into it. The owner adds the `include` by hand.
- The DMARC record that Cloudflare adds tells receiving servers to reject mail that is not authenticated for this domain. If another service also sends mail for the domain, the owner must first make sure that its mail passes DMARC.

An owner who does not want to give flaremail an API token can do steps 1 to 6 in the Cloudflare dashboard and then add the domain to the directory.

### 6.2 Subdomains

Cloudflare allows a catch-all rule only on a zone's apex domain (`example.com`, not `team.example.com`). For a subdomain, flaremail creates one routing rule per address and removes it when the address is deleted. A domain can have 200 rules, and a zone can have 30 mail domains, counting the apex.

### 6.3 Removing a domain

Removing a domain turns off its routing rules and deletes its addresses from the directory. Mailboxes are kept until they are deleted themselves, because a mailbox can have addresses on other domains.

## 7. The proxy

### 7.1 What it does

Mail apps speak IMAP, POP3 and SMTP over raw TCP connections, which a Worker cannot accept directly. The proxy is a small program that accepts those connections and turns each command into a call to the Worker's HTTP API.

The proxy is not a mail server. Incoming mail goes to Cloudflare and outgoing mail leaves through Cloudflare, so the proxy's server needs no port 25, no reverse DNS and no sending reputation. It keeps no mail, no database and no Cloudflare credentials.

### 7.2 Setting it up

The owner does this on setup's Mail apps page or, later, under Admin → Mail apps.

1. The owner enters the server's public IP address. Through the API token, flaremail points a name, `mail.<domain>` unless the owner picks another, at it with A (and AAAA) records. They are DNS only (not proxied), because Cloudflare's HTTP proxy does not carry mail ports. Many mail apps try `mail.<domain>` on their own, so the web inbox defaults to `webmail.<domain>` to leave that name free.
2. The owner runs `curl -fsSL https://<api hostname>/proxy/install.sh | sudo sh` on the server. The Worker serves the script with the proxy's hostname and its own API hostname filled in ([section 8.1](#81-hostnames)), always as an `https://` address so the proxy never sends app passwords in the clear, and serves the proxy's source beside it as `/proxy/source.tar.gz`, which the web build packs from `apps/proxy`. The script installs Docker if the server has none, builds the image from that source, so no published image or copy of the repository is needed and the proxy matches the Worker, and starts the container on ports 993 (IMAP), 995 (POP3), 465 and 587 (SMTP), and port 80, which the proxy uses to obtain and renew its own Let's Encrypt certificate and to say which version it runs. The script also installs an updater: a systemd service that asks the Worker once a minute (`/proxy/update`) whether the owner pressed **Update proxy** under Admin → Mail apps, and if so downloads the source again, builds the image on freshly pulled base images (`docker build --pull`) and restarts the container. The Worker reads the running version from the proxy and compares it with its own, the first 12 hex digits of the SHA-256 of the source, so it offers an update whenever a deploy changed the proxy. The updater runs nothing it downloads outside Docker, so the Worker can change the proxy's container but not the server; running the install script again is what changes the updater.
3. The owner tests it. The Worker connects to the proxy by name on each port over the internet, with Cloudflare's outbound sockets, and checks the certificate. When a TLS connection fails, it opens a plain TCP connection to the same port to tell a closed port from a refused certificate, because the socket API does not say why a handshake failed. It then tries a login that is meant to fail: the proxy says the password is wrong only after the Worker said so, which shows that the proxy reaches the API.
4. In a mail app, people enter that hostname as the server, the full email address as the username, and an app password created in the web inbox, which shows the hostname.

Users on every domain use the same server name. The email address in the login is what selects the domain and the mailbox.

By hand, the same as the script does:

```sh
docker build -t flaremail/proxy apps/proxy
docker run -d --name flaremail-proxy --restart unless-stopped \
  -p 993:993 -p 995:995 -p 465:465 -p 587:587 -p 80:80 \
  -e PROXY_HOSTNAME=mail.example.com \
  -e FLAREMAIL_API_URL=https://mailapi.example.com \
  -v flaremail-proxy:/data \
  flaremail/proxy
```

Every setting, and running it with a certificate you already have, is in [`apps/proxy/README.md`](../apps/proxy/README.md).

### 7.3 A session

```text
Mail app              Proxy                   flaremail Worker
   │                     │                           │
   │─ TLS, LOGIN ───────►│─ POST /v1/sessions ──────►│ check app password
   │                     │◄─ token for one mailbox ──│
   │─ FETCH / RETR ─────►│─ GET messages ───────────►│ mailbox index + R2
   │◄─ message ──────────│◄─ headers, raw body ──────│
   │─ IDLE ─────────────►│═ WebSocket ══════════════►│ pushes "new mail"
   │─ SMTP send ────────►│─ POST send (raw MIME) ───►│ Email Sending
```

- **Login.** The proxy passes the address and app password to the Worker and gets back a short-lived token for that one mailbox. It keeps the login in memory for the life of the connection and renews the token when it expires. Revoking an app password therefore cuts off open connections within minutes.
- **Reading.** Each IMAP or POP3 command becomes an API call. The proxy keeps only per-connection state in memory, such as the selected folder and IMAP's sequence numbers.
- **New mail.** While a mail app waits in IMAP `IDLE`, the proxy holds a WebSocket to the mailbox object and relays its change events.
- **Sending.** The proxy hands the raw message and its recipients to the Worker's send endpoint.

### 7.4 Protocol mapping

| The mail app sends                                                        | The proxy does                                                                                                        |
| ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| IMAP `LOGIN` or `AUTHENTICATE PLAIN`, POP3 `USER` and `PASS`, SMTP `AUTH` | Calls `POST /v1/sessions` and keeps the token in memory. Logins are accepted only over TLS.                           |
| IMAP `LIST`, `CREATE`, `RENAME`, `DELETE`                                 | Calls the folder endpoints.                                                                                           |
| IMAP `SELECT`, `STATUS`                                                   | Reads the folder's counters and UID list.                                                                             |
| IMAP `FETCH` of flags, sizes, headers or structure                        | Reads the index. R2 is not touched.                                                                                   |
| IMAP `FETCH` of a body or a part, POP3 `RETR` and `TOP`                   | Streams the raw message from R2 through the Worker.                                                                   |
| IMAP `STORE`, `COPY`, `MOVE`, `EXPUNGE`, POP3 `DELE`                      | Calls the flag, copy, move and delete endpoints.                                                                      |
| IMAP `APPEND`                                                             | Uploads a raw message into a folder.                                                                                  |
| IMAP `SEARCH`                                                             | Calls the search endpoint.                                                                                            |
| IMAP `IDLE`                                                               | Holds a WebSocket to the mailbox object.                                                                              |
| SMTP `MAIL`, `RCPT`, `DATA`                                               | Calls the send endpoint with the raw message and its recipients. Refuses more than 50 recipients or more than 25 MiB. |

The first version supports IMAP4rev1 with the IDLE, UIDPLUS, MOVE and SPECIAL-USE extensions, POP3 with `UIDL` and `TOP`, and SMTP submission with `AUTH PLAIN` and `AUTH LOGIN`. *As built:* IMAP also has CONDSTORE and QRESYNC, from the index's `modseq` and its removal records. A client that resyncs after more than 30 days is told every UID it asked about that is gone, as RFC 7162 allows.

POP3 sees only the inbox. The list of messages is fixed at login, and `DELE` moves a message to Trash when the session ends.

### 7.5 Operating notes

- **It holds nothing durable.** The only thing on its disk is its TLS certificate. It can be replaced at any time, and two can run behind the same name.
- **If it stops, nothing is lost.** Mail apps cannot connect, but mail keeps arriving and the web inbox and the API keep working.
- **It sees traffic in the clear.** It ends the TLS connection from the mail app, so passwords and messages pass through it. It must run on a server the owner controls.
- **First sync of a large mailbox is the slow case.** Every command is a round trip to the Worker, so the proxy batches requests and streams bodies.

### 7.6 Why the proxy is not on Cloudflare

A Worker can receive a raw TCP connection only through a Spectrum application, and that feature is in public beta. As of 2026-12-07:

- Spectrum is not available on Free zones.
- A Pro or Business zone can have one Spectrum application that targets a Worker, on one port.
- Below Spectrum Enterprise, Spectrum passes TLS through untouched, and a Worker cannot perform the TLS handshake itself. A Cloudflare Container would have to sit behind the Worker to do it.

IMAP, POP3 and SMTP need at least three ports, so this route would take three paid zones or Spectrum Enterprise. That does not fit a product that should work on a Free zone. Because the proxy needs only the HTTP API, the same program could later run in a Cloudflare Container if these limits loosen.

## 8. HTTP API

The web inbox, the proxy and other applications use one API. It is JSON over HTTPS under `/v1`.

### 8.1 Hostnames

The Worker answers on two hostnames. The web hostname is a Custom Domain of the Worker in a zone in the owner's account, which setup creates. The API hostname is the Worker's `workers.dev` address, or a Custom Domain the owner adds, such as `mailapi.example.com`.

| Hostname | Example               | In front of it        | Serves                                         | Accepts                        |
| -------- | --------------------- | --------------------- | ---------------------------------------------- | ------------------------------ |
| Web      | `webmail.example.com` | An Access application | The web inbox, and the API calls that it makes | Only the Access token          |
| API      | `mailapi.example.com` | Nothing               | The API under `/v1`, and the MCP server at `/mcp` | Only API keys and proxy tokens, and agent keys at `/mcp` |

There are two because Access stops every request that has not signed in through a browser, and the proxy and other applications cannot do that. Access service tokens would let them through, but then every application and every proxy would need a second credential that cannot be limited to one mailbox. Cloudflare's switch that puts Access in front of a whole Worker does not help: it covers every hostname of the Worker, including `workers.dev`, and it refuses WebSocket upgrades with a `403`. flaremail therefore uses an ordinary Access application on the web hostname alone. Such an application must be on a domain in a zone in the account, so the web inbox cannot be served from `workers.dev`.

The Worker decides by hostname which credential it accepts, and never accepts both kinds on the same hostname. Any hostname other than the web hostname, including `workers.dev`, behaves as the API hostname and does not serve the web inbox.

### 8.2 Web sign-in

Access signs people in. flaremail decides what each of them can open.

- **Who gets in.** The Access application's policy decides who can reach the web hostname. flaremail then looks the person up in `users`. Someone who passes Access but has no flaremail user sees a page that says so. This differs from agentic-inbox, where anyone who passes Access can open every mailbox.
- **Checking the token.** On every request, Access adds a signed token in the `Cf-Access-Jwt-Assertion` header. The Worker verifies it with the public keys at `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs`, checks the issuer, the application's audience tag (`aud`) and the expiry time, and reads the person's address from the `email` claim. Access rotates its signing key every six weeks, so the Worker caches the keys and fetches them again when a token names a key it does not have.
- **Failing closed.** The Worker does not assume that Access is in front of it. A request without a valid token is refused, and until the team domain and audience tag are configured, every request to the web hostname is refused. A missing or misconfigured Access application therefore lets nobody in, not everybody.
- **Adding and removing people.** The owner adds a person in flaremail by email address. When setup created the Access application, its reusable policy lists every flaremail user's address, and flaremail updates it whenever a person is added or removed, making it again if it was deleted ([open question 10](#12-open-questions)). With an application made by hand, the owner adds the address to its policy too. Access takes a seat for each person at their first sign-in ([section 11](#11-cloudflare-limits-that-shape-the-design)).
- **Identity providers.** A new Zero Trust organization signs people in with their Cloudflare account, limited to members of the owner's Cloudflare account. Everyone else needs another identity provider, so setup turns on one-time PIN by email; the owner can add others, such as Google or GitHub. [Section 9](#9-security) describes a risk with one-time PIN.
- **Cross-site requests.** The browser sends Access's `CF_Authorization` cookie with requests to the web hostname, and the cookie's `SameSite` setting defaults to `None`. A page on another site could therefore make the browser send a request that Access lets through. The Worker refuses any request that changes something, and any WebSocket upgrade, unless its `Origin` is the web hostname. Setup also sets the application's cookie to `SameSite=Lax` and `HttpOnly`.
- **Sessions.** An Access session lasts 24 hours unless the policy or the application sets another length. When it ends, the web inbox's API calls fail, and the web inbox reloads the page so that Access can sign the person in again. Signing out goes to `/cdn-cgi/access/logout` on the web hostname, which ends the person's Access session for every application in the account.

### 8.3 Credentials

| Credential     | Used by                                           | Can reach                                                                                                  |
| -------------- | ------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| Access sign-in | The web inbox, on the web hostname                | The mailboxes the signed-in user has access to, plus admin functions for owners and domain administrators. |
| API key        | Other applications, on the API hostname           | The whole deployment, one domain or one mailbox, with read, send or manage permission.                     |
| App password   | Mail apps, through the proxy, on the API hostname | One mailbox. The proxy exchanges it for a short-lived token.                                               |
| Agent key      | AI agents, at `/mcp` on the API hostname          | One mailbox, through the MCP server's tools only. Only an admin of the mailbox makes one ([AI features, 4.12](ai-features.md#412-mcp-server)). |

### 8.4 Endpoints

| Area         | Method and path                                                        | Purpose                                                                                                                           |
| ------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Domains      | `GET`, `POST /v1/domains`; `DELETE /v1/domains/{domain}`               | List, add and remove mail domains.                                                                                                |
| Mailboxes    | `GET`, `POST /v1/mailboxes`; `PATCH`, `DELETE /v1/mailboxes/{mailbox}` | List, create, change and delete mailboxes.                                                                                        |
| Addresses    | `GET`, `POST /v1/addresses`; `DELETE /v1/addresses/{address}`          | Point an address or alias at one or more mailboxes.                                                                               |
| Users        | `GET`, `POST /v1/users`; `PATCH`, `DELETE /v1/users/{user}`            | Add people by the email address they sign in to Access with, and set their role and the mailboxes they can open.                  |
| Folders      | `GET`, `POST /v1/mailboxes/{mailbox}/folders`                          | List and create folders.                                                                                                          |
| Messages     | `GET /v1/mailboxes/{mailbox}/messages`                                 | List, search, or fetch what changed since a counter value.                                                                        |
|              | `GET /v1/mailboxes/{mailbox}/messages/{message}`                       | Headers, text, HTML and attachment list. Adding `/raw` returns the original bytes, and `/attachments/{n}` returns one attachment. |
|              | `PATCH`, `DELETE /v1/mailboxes/{mailbox}/messages/{message}`           | Change flags, move to another folder, delete.                                                                                     |
|              | `POST /v1/mailboxes/{mailbox}/messages`                                | Store a raw message in a folder. Used for drafts and IMAP `APPEND`.                                                               |
| Imports      | `GET`, `POST /v1/mailboxes/{mailbox}/imports`; `GET`, `DELETE …/imports/{import}` | Copy mail from another provider's account over IMAP, and follow or stop the import ([section 5.7](#57-importing-mail)). |
|              | `POST /v1/mailboxes/{mailbox}/imports/messages`                        | Store one message from an export file, recognizing one already imported.                                                          |
| Sending      | `POST /v1/mailboxes/{mailbox}/send`                                    | Send as one of the mailbox's addresses, from JSON fields or raw MIME.                                                             |
| Live updates | `GET /v1/mailboxes/{mailbox}/events`                                   | A WebSocket that reports changes as they happen.                                                                                  |
| Webhooks     | `GET`, `POST /v1/webhooks`; `DELETE /v1/webhooks/{webhook}`            | Register a URL to be called when events occur.                                                                                    |
| Credentials  | `POST /v1/sessions`; `/v1/app-passwords`; `/v1/api-keys`               | Exchange an app password for a proxy token, and create or revoke app passwords and API keys.                                      |
| Updates      | `GET`, `PUT /v1/updates`; `POST /v1/updates/check`                     | The release the deployment runs, the latest release, and whether the owner's copy has its update workflow ([section 10.4](#104-updates)). |

Message paths include the mailbox because messages live in per-mailbox storage. The Worker needs the mailbox ID to find the right mailbox object.

[docs/api.md](api.md) is the complete reference, with request and response shapes.

### 8.5 Webhooks

A webhook is registered for the whole deployment, one domain or one mailbox. The events are `message.received`, `message.delivered`, `message.bounced`, `message.failed` and `message.complained`.

- The payload carries IDs and a summary (sender, recipients, subject), not the message body. The application fetches the body through the API if it needs it. Queue messages are limited to 128 KB, and this also keeps mail content out of third-party logs.
- Each call is signed with the webhook's secret over a timestamp and the body, so the receiver can verify it.
- Calls are delivered through a queue and retried with a delay when the receiver fails. A receiver can get the same event more than once and should handle that.

### 8.6 Conventions

- Authentication is a bearer token for API keys and proxy tokens on the API hostname, and the Access token on the web hostname.
- Lists are paged with a cursor.
- `POST .../send` accepts an `Idempotency-Key` header, so a retried request does not send twice.
- Errors have a stable code and a readable message. Email Sending's error codes, such as a reached daily limit or a suppressed recipient, are mapped to these.
- Breaking changes get a new version prefix. An older proxy keeps working against a newer Worker within `/v1`.

## 9. Security

- **Mailbox isolation.** Every request is resolved to a credential, then to the mailbox IDs that credential may open, then to those mailbox objects. No query spans mailboxes. R2 keys start with the mailbox ID.
- **Credentials.** App passwords and API keys are random values that flaremail generates, shows once and stores as hashes. flaremail has no user passwords, because people sign in through Access.
- **Sign-in.** Access signs people in to the web inbox, and the Worker verifies Access's token on every request instead of trusting that Access is in front ([section 8.2](#82-web-sign-in)). A new deployment cannot be claimed by a stranger who finds its `workers.dev` address first: setup starts only for a browser that gives the API token the Worker was deployed with ([section 10.2](#102-first-run-setup)).
- **One-time PIN to a flaremail address.** With one-time PIN, Access emails a code to the address the person signs in with. If that address is on one of the deployment's own domains, anyone who can read the mailbox it reaches can sign in as that person. That includes the other users of a shared address and, for an address that does not exist, whoever reads the domain's catch-all mailbox. People should sign in with an address outside flaremail or with another identity provider. The admin screen warns when a user's sign-in address is on one of the deployment's domains.
- **Login throttling.** Failed app-password logins are counted in 15-minute windows: 10 for one address from one client, 30 from one client, and 100 for one address. A client is one IPv4 address or one IPv6 /64 network, since one person often holds a whole /64. Counting the address and the client together means a device that keeps retrying an old password does not lock out the user's other devices. The two per-client limits refuse a login before its password is looked at. The per-address limit does not: one machine could reach it by trying from many networks, or by naming a different client each time, and keep the address's own mail apps out. Past it, wrong passwords are turned away from every client and the right one still signs in. App passwords carry about 79 bits of randomness, so guessing is not what it has to stop. The proxy passes the mail app's IP address to the Worker for this, and each mail app is counted on its own, with nothing against the proxy as a whole, so one app's failures cannot lock out every other. The Worker believes that address only from the proxy's own addresses, as entered in the proxy settings, and for IPv6 anywhere in that /64, since a server may reach out from another address in its block. From any other sender, the address it names is counted only together with that sender, so a caller cannot charge failures to someone else's address; the sender as a whole may fail 1,000 times, room for a proxy whose IPv6 address was not entered. A login checks the counts with one read, and only a failure is recorded, with one atomic increment per count, so mail apps that open several connections at once are not refused. A burst of parallel failures can pass a limit by as many attempts as are in flight. Web sign-in goes through Access, not through flaremail.
- **Revoking access.** App passwords, the proxy tokens made from them, API keys and webhooks work only while the person who made them still holds the rights they stand for: a key for the whole deployment needs its maker to be the owner, a domain key needs a domain admin of that domain, a mailbox credential needs access to the mailbox, and an AI agent's key needs its maker to administer the mailbox. Removing someone from a mailbox, demoting them or deleting them stops their credentials at once. A domain admin manages a mailbox only when every one of its addresses is on their domains.
- **Sending.** The From check in [section 5.3](#53-sending) stops one mailbox from sending as another. The per-mailbox daily limit protects the account's shared sending quota and reputation.
- **The proxy.** A compromised proxy can read what passes through it while it is compromised. It cannot read other mailboxes, because it has no credential of its own.
- **Cloudflare API token.** It is the Worker secret `FLAREMAIL_CF_API_TOKEN`, and flaremail keeps no other copy. The prefix keeps it apart from `CF_API_TOKEN`, which Wrangler would otherwise take as its own deploy credential if the name reached a build's environment. It sets up domains, the web hostname, Access and the proxy's DNS record, and keeps the Access policy in step with flaremail's people. It can be limited to the zones flaremail uses. Setup compares the token a visitor gives with the secret, by hash and in constant time, and counts failures per 15 minutes: after 10 from one client IP address that client is refused, and after 100 in all, wrong tokens are refused from everyone while the right one still starts setup, so strangers cannot keep the person who deployed out.
- **Passwords for imports.** The app password for an old account is sent to the owner's Worker and kept in that import's own Durable Object, never in the directory or a log, and only until the import ends. Importing needs the `manage` permission on the mailbox. The Worker connects only to the host the person names, never on port 25.
- **HTML mail.** The web inbox sanitizes HTML, shows it in a sandboxed frame, and blocks remote images until the user allows them.
- **Mailbox pictures.** Mail from one mailbox to another on the same deployment shows the sender's picture. Anyone can write such an address in a From field, and a familiar picture would make a forged message more believable, so the Worker names a picture only on mail whose DMARC check passed, or that the From domain's own DKIM signature proves, and on the mailbox's own Sent mail and drafts. An address that several mailboxes share shows none. A picture's ID is random, and any flaremail user or API key that has it can read the picture. Only PNG, JPEG and WebP are accepted, told by their first bytes, and the web inbox draws a chosen image anew before it uploads it, which leaves out metadata such as a photo's location. No outside service, such as Gravatar, is asked.
- **Install count.** The only thing a deployment sends about itself is a random ID and its version, to the install counter, and the owner can turn that off ([section 10.6](#106-install-count)).
- **Release check.** Once a day the Worker reads flaremail's public releases feed on GitHub, and sends nothing about the deployment. It accepts only a release with a version such as `1.2.0` and a link to a release page on github.com, and does nothing with it but show it in Admin. It also asks GitHub for two pages of the owner's copy, which GitHub hosts anyway, to see whether the copy has its update workflow. flaremail holds no GitHub credential: **Add the update workflow** only opens GitHub's own page for a new file, and the owner commits it there.

## 10. Deployment and operations

### 10.1 One-click deploy

The repository carries a Deploy to Cloudflare button. Clicking it copies the repository into the owner's GitHub or GitLab account, as a new repository rather than a fork ([section 10.4](#104-updates)), builds it with Workers Builds, and creates the resources named in the Worker's configuration: the D1 database, the R2 bucket, the Durable Object classes and the queues. The deploy script applies D1 migrations before it deploys. The button asks for one secret, the Cloudflare API token, and does not create Custom Domains or the Access application, because both depend on the owner's own domain. Setup does, with that token ([section 10.2](#102-first-run-setup)).

The button has two constraints that affect the repository:

- The repository must be public on GitHub or GitLab.
- Monorepos are only partly supported. The directory that the button points at must be self-contained, including its dependencies. [Section 13](#13-repository-layout) covers what that means here.

### 10.2 First-run setup

1. The owner creates a Cloudflare API token with flaremail's permissions (the README lists them) and deploys with the button, which sets it as the Worker secret `FLAREMAIL_CF_API_TOKEN` and asks for the account ID as the variable `CF_ACCOUNT_ID`. A deploy resets that variable to `wrangler.jsonc`'s empty value, so the Worker keeps the ID in D1 too.
2. The owner opens the Worker's `workers.dev` address. Until setup finishes, every hostname but the web hostname serves the setup pages. The address is public, so the page first asks for the token again. The Worker compares it with the secret and, if it matches, sets a cookie for a setup session: `HttpOnly`, `SameSite=Strict`, valid for 24 hours, stored as a hash. With it the browser acts as the owner on that hostname, for the admin endpoints and setup's own, but cannot open mail. A changing request must come from the page itself (`Origin`).
3. The owner answers the setup pages: the first domain, their own sign-in address and mailbox, other people, the deployment's default settings and theme, the web inbox's address, and optionally the proxy for mail apps ([section 7.2](#72-setting-it-up)). The answers stay in the browser until the last page.
4. The last page carries them out, step by step, through the API and the Cloudflare API: it makes the owner, sets up Email Routing and Email Sending for the domain ([section 6.1](#61-adding-a-domain)), adds the people and their mailboxes, saves the defaults, creates the Zero Trust organization if the account has none, makes the web hostname a Custom Domain of the Worker, and creates the Access application with a reusable policy listing flaremail's people, its cookie set to `SameSite=Lax` and `HttpOnly`, and one-time PIN sign-in. Every step can run again, and finds what an earlier run made.
5. Finishing records that setup is done and ends the session. The `workers.dev` address goes back to serving only the API, and the owner signs in at the web hostname through Access.

The web hostname, the Access application's team domain and audience tag, and the defaults are kept in D1's `settings` table, which a redeploy never touches. The variables `WEB_HOSTNAME`, `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD` and `OWNER_EMAIL` still take precedence when set in the dashboard, so the owner can always recover sign-in from the dashboard, or set a deployment up by hand: with `OWNER_EMAIL` set, the first sign-in through Access creates the owner, and setup counts as done. Deleting the `setup_completed_at` setting opens setup again.

### 10.3 Plan and cost

flaremail needs the Workers Paid plan. On the Free plan, Email Sending delivers only to verified addresses, and a Worker gets 10 ms of CPU time per request, which is tight for parsing mail. Access works on the Zero Trust Free plan for up to 50 people.

| Item              | Cost on 2026-12-07                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workers Paid plan | $5 a month minimum. Includes 10 million requests and 30 million CPU milliseconds a month.                                                                                                                           |
| Incoming mail     | No charge from Email Routing. The Worker's requests count towards the plan.                                                                                                                                         |
| Outgoing mail     | 3,000 messages a month included, then $0.35 per 1,000.                                                                                                                                                              |
| R2                | 10 GB of storage free, then billed per GB.                                                                                                                                                                          |
| Durable Objects   | 5 GB of SQLite storage included, then $0.20 per GB a month. 1 million requests a month included, then $0.15 per million. Running time beyond an included amount is also billed. Idle objects are not billed for it. |
| Queues            | 1 million operations a month included, then $0.40 per million.                                                                                                                                                      |
| Access            | Zero Trust Free plan: 50 users. Above that, the pay-as-you-go plan is $7 per user a month. API keys and app passwords do not count as users.                                                                        |
| Proxy             | Any small Linux server with a public IP address.                                                                                                                                                                    |

### 10.4 Updates

- **Worker.** A new commit on the owner's copy of the repository makes Workers Builds deploy it. D1 migrations run in the deploy script, and each mailbox object applies its own migrations when it next runs.
- **Getting the commit.** The button's copy is not a fork and carries none of flaremail's history, so GitHub's Sync fork and `git pull` cannot bring changes into it. The repository therefore carries a workflow, `.github/workflows/update.yml`. The button leaves `.github` out of its copy, so the repository carries the same file again at `github/workflows/update.yml`, which the button does copy, and `pnpm release` refuses to release while the two differ. The owner adds the workflow once: **Add the update workflow** in Admin opens GitHub's page for a new file in the copy (`/new/<branch>?filename=.github/workflows/update.yml&value=…`), filled in with the workflow the Worker bundles from `github/workflows/update.yml`, and the owner commits it there. GitHub lets only a person on its website, or a login allowed to change workflows, add a workflow file, and flaremail holds no GitHub credential. Running the update script from a clone also adds it, when the copy is on GitHub and has never had it. The Worker learns the copy's address from its build: the web build reads the checkout's `origin` remote and `WORKERS_CI_BRANCH`, and writes them to `github-copy.json` among the inbox's files. Cloudflare does not document the checkout's remote, so when the build found none, Admin asks the owner for the address. Once a day, or when the owner runs it, it fetches flaremail and runs flaremail's latest `scripts/update-from-upstream.sh`, so fixes to the script reach copies without changing the workflow. The script finds a merge base itself: the flaremail commit the last update took, recorded in that commit's `Flaremail-Upstream` trailer; the merge base, if the histories are shared; or, on a button copy's first update, the flaremail commit whose files differ least from the copy's first commit. A three-way merge from there keeps the owner's own changes, such as anything the button wrote into `wrangler.jsonc`, and the script pushes the result as one commit on top of the copy. When both sides changed the same lines it stops and names the files, and the owner runs the same script from a clone, which leaves the conflicts in the working tree to resolve. A workflow's token cannot change workflow files, and the rest of `.github`, such as issue forms, is for flaremail's own repository, so in GitHub Actions the script leaves `.github` as the copy has it. It warns when flaremail's `update.yml` differs, and does not stop when both changed the same lines in `.github`. From a clone it takes flaremail's changes there, except to files the copy does not have: the button left them out, which git would otherwise report as a conflict. `.github` does not count either when the script looks for the commit a button copy was made from. Copies on GitLab run the script from a clone.
- **Copies take releases.** The update script takes the highest release tag, such as `v1.2.0`, and skips pre-releases, so a change on flaremail's `main` reaches copies within a day of being released, not of being merged. A copy can skip releases, so a migration must work on the data any earlier release left. `main` should still always deploy: a deployment from a clone, or an update with `UPSTREAM_REF=main`, takes it as it is.
- **Proxy.** After a deploy that changed the proxy's source, **Update proxy** under Admin → Mail apps has the updater on the proxy's server rebuild it ([section 7.2](#72-setting-it-up)).
- **Releases.** A release is a tag such as `v1.2.0`, made with `pnpm release 1.2.0` (`scripts/release.mjs`), which also sets `version` in the root `package.json` in the same commit. The Worker builds that version in (`packages/core/src/version.ts`), so a deployment knows which release it runs even though a button copy has none of flaremail's tags.
- **Telling the owner.** Once a day, from the cron, and when the owner opens Admin after a day without a check, the Worker reads the releases feed of flaremail's GitHub repository (`releases.atom`) and keeps the latest release in the directory's settings. The latest release is the highest tag such as `v1.2.0`, the one copies update to. The feed is a web page rather than GitHub's API, whose limit on unauthenticated calls is per IP address and so shared by every Worker behind the same Cloudflare addresses. Admin shows a notice while a newer release is out. The same check looks for the workflow in the copy: a request for the file's page on github.com, and, when that is not found, for the copy's own page, which tells a copy without the workflow from one GitHub does not show, such as a private one. A copy takes a release within a day, so when one is two days old and the deployment still runs an older version, the notice says that the copy has stopped updating itself: with **Add the update workflow** when the workflow is missing or cannot be seen, and otherwise that it was turned off or stopped on a conflict.

### 10.5 Backup and export

- Any mail app connected over IMAP can copy all mail out.
- Each mailbox object's database can be restored to any point in the last 30 days. This is a Durable Objects feature.
- Raw messages in R2 are not covered by that. A message removed from R2 is gone, so emptying Trash is final.

### 10.6 Install count

So that flaremail's maintainer knows how many people use it, each deployment tells the install counter that it exists, once a day from the cron, after setup is finished. The counter is a small Worker the maintainer runs at `flaremail.sakibhasan.dev` (`apps/counter`); it is not part of a deployment, and the Deploy button does not build it.

- **What is sent.** `PUT /v1/installs/<id>` with `{"version": "1.2.0"}`. The ID is a random UUID the deployment makes at its first send and keeps in the directory's settings; it has nothing to do with the deployment's domains, people or mail. The request leaves from Cloudflare's network, so the counter does not see the owner's IP address either.
- **What is kept.** One row per ID: the version, and when it was first and last heard from. The counter keeps no logs. `GET /v1/count` publishes the number of installs heard from in the last 7 days, by version, and the number ever counted; `GET /v1/badge` is the same number for a shields.io badge.
- **Turning it off.** It is on unless the owner turns it off in Admin → Overview → Install count. The setup's last page says so. Turning it off sends `DELETE /v1/installs/<id>` and forgets the ID, so turning it on again counts the deployment as a new install. If the delete does not arrive, the install drops out of the 7-day count anyway.
- **Limits.** Anyone can send a made-up ID, so the count is an estimate. It also leaves out deployments that never finish setup and those whose owner turned counting off.

## 11. Cloudflare limits that shape the design

Values are as documented on 2026-12-07.

| Limit                             | Value                                                                                                                                                               | What it means for flaremail                                                                                                 |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Message size, in and out          | 25 MiB                                                                                                                                                              | Cloudflare refuses larger mail before flaremail sees it.                                                                    |
| Recipients per outgoing message   | 50                                                                                                                                                                  | The proxy and the API refuse more.                                                                                          |
| Outgoing mail on Workers Free     | Verified addresses only                                                                                                                                             | Workers Paid is required.                                                                                                   |
| Daily sending quota               | Starts low for a new account and grows with reputation. The figure is not published.                                                                                | It is shared by all domains and mailboxes, so flaremail keeps its own per-mailbox limit.                                    |
| Intended use of Email Sending     | Cloudflare describes it as transactional email                                                                                                                      | Person-to-person mailbox use is not addressed. See section 12.                                                              |
| Catch-all rule                    | Apex domain only                                                                                                                                                    | Addresses on a subdomain need one rule each.                                                                                |
| Routing rules per domain          | 200                                                                                                                                                                 | A subdomain can have at most 200 addresses.                                                                                 |
| Mail domains per zone             | 30, counting the apex domain                                                                                                                                        | Limits the number of subdomains used for mail.                                                                              |
| MX records                        | Email Routing needs sole control                                                                                                                                    | A domain cannot split its mail with another provider.                                                                       |
| Verified destination addresses    | 200 per account                                                                                                                                                     | Forwarding to outside addresses with `message.forward()` is limited to these.                                               |
| Durable Object storage            | 10 GB per object                                                                                                                                                    | This is the per-mailbox index limit. Bodies are in R2.                                                                      |
| D1 database size                  | 10 GB                                                                                                                                                               | Ample for the directory.                                                                                                    |
| Worker memory                     | 128 MB                                                                                                                                                              | A 25 MiB message can be held in memory and parsed.                                                                          |
| Queue message size                | 128 KB                                                                                                                                                              | Webhook events carry IDs and summaries, not bodies.                                                                         |
| Rate Limiting binding             | Approximate, counted separately in each Cloudflare location, windows of 10 or 60 seconds                                                                            | Usable for coarse flood control only. Strict limits are counted in the mailbox object.                                      |
| Access users on Zero Trust Free   | 50. A person takes a seat at their first sign-in and keeps it until removed from the Zero Trust organization. When all seats are taken, further people are blocked. | At most 50 people can use the web inbox for free, counting anyone who signs in to other Access applications in the account. |
| Access in front of a whole Worker | Covers every hostname of the Worker, including `workers.dev`. Refuses WebSocket upgrades with a `403`.                                                              | Not used. An Access application covers the web hostname only.                                                               |
| Access application domain         | Must be in an active zone in the account                                                                                                                            | The web inbox needs a custom domain and cannot be served from `workers.dev`.                                                |
| Inbound TCP to a Worker           | Only through Spectrum, in beta. Not on Free zones. One application and one port on Pro or Business.                                                                 | The proxy runs outside Cloudflare.                                                                                          |
| Deploy to Cloudflare button       | Public GitHub or GitLab repository. The deployed directory must be self-contained.                                                                                  | Shapes the repository layout.                                                                                               |

## 12. Open questions

### To test first

The design rests on these, and the documentation does not settle them.

1. **One Worker for several domains.** The rule format allows it, but Cloudflare's documentation never shows one Worker receiving mail for more than one domain. Test with two zones before building anything else.
2. **The Worker action in the routing API.** The API reference does not say whether the action's value is the Worker's name or another identifier.
3. **Raw sending.** For a raw MIME message, the documentation does not say whether the binding accepts several recipients in one call, whether the message's own `Message-ID` is kept, or whether the header allowlist that applies to SMTP also applies. If the binding takes one recipient at a time, Cloudflare's `send_raw` REST endpoint, which takes a list, is the fallback. Mail apps add many headers of their own, such as Outlook's `Thread-Index`, so the Worker may have to remove some. *As built:* the Worker sends raw MIME through `send_raw` when it has an API token and an account ID, and otherwise through the binding with one call per recipient. `send_raw` takes the message as a JSON string, which cannot carry bytes that are not UTF-8 (an 8-bit body in ISO-8859-1, for example), so such a message also goes through the binding, which takes the bytes unchanged. It keeps a short list of standard headers plus `X-*`, `Content-*` and threading headers, and drops the rest, including `Bcc`. Wrangler's local simulator gave the message a new `Message-ID`; what production does is still to be tested.
4. **Delivery events and bounces.** One sentence in the event documentation says that events are published for mail to verified destination addresses, while its examples show other recipients. Another page says that a hard bounce sends a notification to the sender address. Find out what a mailbox user actually receives.
5. **API token permissions.** The permission needed to turn Email Routing on for a domain is not named. `Email Routing Rules Write` and `Email Sending Write` are named for rules and for sending.
6. **Deploy button and setup.** Confirm that the button handles this repository's layout, the `send_email` binding and queue consumers, and that it asks for the `FLAREMAIL_CF_API_TOKEN` secret listed in `.dev.vars.example`. Run setup against a real account: whether creating a Zero Trust organization through the API works on an account that has never opened Zero Trust (the dashboard asks for a plan and payment details first), and whether the token page fills in the permissions the setup link asks for. Its documentation describes Wrangler projects and does not mention Cloudflare's newer `cf` CLI, so the Worker should use a Wrangler configuration unless that is confirmed. For updates ([section 10.4](#104-updates)), confirm that the copy indeed shares no history with flaremail, see what the button changes in it, and check that a push made with the update workflow's token starts a Workers Build.
7. **Access in front of the web hostname.** Cloudflare's documentation recommends an Access application on a hostname for Workers that use WebSockets, but does not say outright that upgrades pass through one. Test the web inbox's live updates through it. Also test whether the Worker's `ctx.access` is filled in for such an application. If it is, the Worker can read the person's identity from it instead of verifying the token itself.

### To decide

8. **Whether Cloudflare accepts mailbox use of Email Sending.** Cloudflare describes the service as transactional and does not say whether ordinary person-to-person mail is acceptable. Together with the beta status and the unpublished daily quota, this is the largest risk to the product. Ask Cloudflare before building the sending side.
9. **Proxy language.** Go has an IMAP server library with a pluggable storage layer (`emersion/go-imap`, whose v2 server package was in beta when checked) and an SMTP server library from the same author. A search found no clearly maintained IMAP server library for Node.js, so a TypeScript proxy would mean writing and maintaining the IMAP protocol layer in this repository. Recommendation: Go, accepting a second language in the repository. *As built:* the first version follows this recommendation, in Go with `emersion/go-imap` v2 and `emersion/go-smtp` (`apps/proxy`).
10. **Keeping Access in step with flaremail's users.** Adding a person in flaremail does not let them past Access, and removing them does not free their Access seat. Through the Cloudflare API, flaremail could keep one reusable Access policy that lists every user's address, and remove departed users from the Zero Trust organization. That needs Access permissions on the owner's API token. Without a token, both steps stay manual. *As built:* setup creates the policy, and flaremail rewrites its list of addresses whenever a person is added or removed. Freeing the seats of departed users is not done yet.
11. **Junk filtering.** Authentication results and sender lists will not catch authenticated spam. *As built:* each mailbox can turn on a spam and phishing filter on Workers AI (section 5.5, [ai-features.md](ai-features.md#41-spam-and-phishing-filter)). It is off by default. It keeps what the reader reports as examples, but does not learn from them yet.
12. **Forwarding to outside addresses.** `message.forward()` reaches only verified destination addresses, 200 per account. Re-sending through Email Sending is the alternative. It counts as outgoing mail, and the From address has to be rewritten for the forwarded message to pass DMARC.
13. **Mail app auto-configuration.** flaremail could publish per-domain records so that mail apps find the server without the user typing it. *As built so far:* the proxy defaults to `mail.<domain>`, which many mail apps try on their own; no SRV or autoconfig records are published.
14. **Caching parsed messages.** See [section 4.4](#44-message-store-r2).
15. **Importing from Microsoft accounts.** It needs OAuth: an application registered with Microsoft, either by each owner in their own tenant (more setup, but nothing shared) or once by the project (simpler, but a shared registration that every deployment depends on). See [section 5.7](#57-importing-mail).

## 13. Repository layout

The repository is a pnpm and Turborepo workspace.

```text
apps/
  worker/   flaremail on Cloudflare: the Worker's entry, and in src/cloudflare what
            packages/core needs from what runs it, the Durable Objects and setup
  web/      web inbox: React with TanStack Router and TanStack Query, built by Vite
            into apps/web/dist, which the Worker serves as static assets
  proxy/    IMAP, POP3 and SMTP proxy in Go, shipped as a Docker image
  counter/  the install counter that flaremail's maintainer runs; not part of a deployment
packages/
  core/     flaremail itself, whatever runs it: receiving, sending, the mailbox and
            import objects, queue jobs, AI features and the HTTP API. src/platform says
            what it needs from what runs it
  api/      API request and response types shared by the Worker and its clients
docs/
  system-design.md
  api.md
  ai-features.md   Workers AI features: the spam filter, smart tabs, key details, and the ones planned
scripts/    pnpm dev:setup, pnpm release, and update-from-upstream.sh, which
            updates a copy of flaremail
.github/workflows/update.yml   runs the update script in a copy once a day
.github/workflows/flaremail-ci.yml   checks pull requests and main
github/workflows/update.yml    the same file, which the Deploy button copies and Admin adds
wrangler.jsonc   the Worker's configuration
```

The Deploy to Cloudflare button needs the directory it points at to be self-contained. The Worker's `wrangler.jsonc` therefore sits at the repository root, and the button points at the root: the whole workspace is the self-contained directory. Its `deploy` script builds the web inbox, applies D1 migrations and deploys, and Wrangler bundles `packages/core` and `packages/api` into the Worker. Whether Workers Builds installs a pnpm workspace this way is still part of open question 6.

## References

Cloudflare Email Service:

- [Limits](https://developers.cloudflare.com/email-service/platform/limits/)
- [Pricing](https://developers.cloudflare.com/email-service/platform/pricing/)
- [Email handler for Workers](https://developers.cloudflare.com/email-service/api/route-emails/email-handler/)
- [Routing rules and addresses](https://developers.cloudflare.com/email-service/configuration/email-routing-addresses/)
- [Subdomains](https://developers.cloudflare.com/email-service/configuration/subdomains/)
- [Domain configuration and DNS records](https://developers.cloudflare.com/email-service/configuration/domains/)
- [Postmaster information](https://developers.cloudflare.com/email-service/reference/postmaster/)
- [Sending from Workers](https://developers.cloudflare.com/email-service/api/send-emails/workers-api/)
- [Sending over SMTP](https://developers.cloudflare.com/email-service/api/send-emails/smtp/)
- [Email headers](https://developers.cloudflare.com/email-service/reference/headers/)
- [Event subscriptions](https://developers.cloudflare.com/email-service/reference/event-subscriptions/)
- [Deliverability](https://developers.cloudflare.com/email-service/concepts/deliverability/)

Cloudflare Workers platform:

- [Workers `connect()` handler](https://developers.cloudflare.com/workers/runtime-apis/handlers/connect/)
- [Spectrum protocols per plan](https://developers.cloudflare.com/spectrum/protocols-per-plan/)
- [Route TCP traffic to a Worker](https://developers.cloudflare.com/spectrum/how-to/route-tcp-traffic-to-a-worker/)
- [Deploy to Cloudflare buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
- [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/)
- [Rate Limiting binding](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/)
- [Durable Objects SQLite storage](https://developers.cloudflare.com/durable-objects/api/sqlite-storage-api/)
- [Durable Objects WebSockets](https://developers.cloudflare.com/durable-objects/best-practices/websockets/)
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits/)
- [Queues limits](https://developers.cloudflare.com/queues/platform/limits/)
- [Cloudflare Access on Workers](https://developers.cloudflare.com/workers/configuration/cloudflare-access/)

Cloudflare Access:

- [Self-hosted public application](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/self-hosted-public-app/)
- [Access policies](https://developers.cloudflare.com/cloudflare-one/access-controls/policies/)
- [Validate the Access token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/)
- [Authorization cookie](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/)
- [Session management](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/)
- [Seat management](https://developers.cloudflare.com/cloudflare-one/team-and-resources/users/seat-management/)
- [Cloudflare as an identity provider](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/cloudflare/)
- [One-time PIN](https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/)
- [Zero Trust plans](https://www.cloudflare.com/plans/sase-zero-trust.md)

Other:

- [cloudflare/agentic-inbox](https://github.com/cloudflare/agentic-inbox)
- [go-imap v2 `imapserver` package](https://pkg.go.dev/github.com/emersion/go-imap/v2/imapserver)
