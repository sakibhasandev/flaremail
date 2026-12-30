# flaremail HTTP API

The flaremail Worker serves an HTTP API under `/v1`. The web inbox, the mail proxy and your own programs all use it. Request and response types are in [`packages/api/src`](../packages/api/src/index.ts); the names below refer to them.

Every deployment also serves an interactive API reference at `/docs/` on its API hostname, such as `https://flaremail.example.workers.dev/docs/`, where you can try each endpoint with an API key, and the OpenAPI 3.1 document behind it at `/docs/openapi.json`. The web inbox links to it under **Settings → API keys**. Both are built from [`packages/api/src/routes.ts`](../packages/api/src/routes.ts) and the types; a Worker test keeps that list in step with the Worker's routes.

## Hostnames and credentials

The Worker decides by hostname which credential it accepts, and never accepts both kinds on one hostname ([design, section 8.1](system-design.md#81-hostnames)).

| Hostname | Example | Accepts |
| --- | --- | --- |
| Web hostname (`WEB_HOSTNAME`) | `webmail.example.com` | Only the Cloudflare Access token. Serves the web inbox and the API calls it makes. |
| Any other hostname, including `workers.dev` | `mailapi.example.com` | Only `Authorization: Bearer …` with an API key or a proxy token, and at `/mcp` an agent key ([MCP server](#mcp-server-for-ai-agents)). |

| Credential | Looks like | Reaches |
| --- | --- | --- |
| API key | `fmk_…` | The whole deployment, one domain or one mailbox, with `read`, `send` and/or `manage`. Created in the web inbox under Settings → API keys. |
| Proxy token | `fmp_…` | One mailbox, for 10 minutes. Obtained with an app password from `POST /v1/sessions`. |
| Agent key | `fmk_…` | One mailbox, for an AI agent, through the [MCP server](#mcp-server-for-ai-agents) at `/mcp` and nowhere else. Made by an admin of the mailbox under Admin → AI agents. |

On the web hostname, requests that change something and WebSocket upgrades must carry an `Origin` equal to the web hostname.

### Permissions

| Permission | Allows |
| --- | --- |
| `read` | Folders, messages, raw messages, attachments, delivery status, filters, sender lists, live updates. |
| `send` | `POST …/send` from the mailbox's own addresses. |
| `manage` | Everything that changes a mailbox: flags, moves, deletes, folders, drafts, appends, filters, sender lists, imports; webhooks within the key's scope; admin endpoints within the key's scope. |

A deployment-scoped key with `manage` acts as the owner.

## Conventions

- Bodies are JSON (`Content-Type: application/json`) unless noted. Raw messages use `Content-Type: message/rfc822`.
- Times are milliseconds since the Unix epoch, UTC.
- IDs are strings with a prefix (`mbx_…`, `dom_…`, `usr_…`, `msg_…`), except folders and sent-message records (`outbound_id`), which are integers within their mailbox. A message keeps its `id` when it moves to another folder; its IMAP `uid` changes. A copy gets a new `id`.
- Lists return `Page<T>`: `{ "items": [...], "next_cursor": "…" | null }`. The message list and sent mail (`…/outbound`) are paged: pass `?cursor=` to continue, and `limit` defaults to 50, at most 500, unless an endpoint says otherwise. The others return everything in one page, with `next_cursor: null`.
- Errors return `{ "error": { "code": "…", "message": "…" } }` with a matching HTTP status. Codes: `bad_request` 400, `unauthorized` 401, `forbidden` 403, `not_found` 404, `conflict` 409, `payload_too_large` 413, `sender_not_allowed` 403, `recipient_suppressed` 422, `mailbox_full` 507, `rate_limited` and `send_limit_reached` and `cloudflare_limit_reached` 429, `sending_failed`, `connection_failed` and `cloudflare_api_error` 502, `not_configured` and `ai_unavailable` 503, `internal` 500.
- A folder in a path or `?folder=` is either its numeric ID or its role: `inbox`, `drafts`, `sent`, `archive`, `junk`, `trash`.
- Each message has a `category`, chosen from its header when it is stored (or by the mailbox's smart tabs, when they are on and the header says nothing), as in Gmail's inbox tabs: `social`, `promotions`, `updates`, `forums`, `purchases`, or `null` for mail in none, such as personal mail. The inbox folder carries `categories`: message and unread counts for each category that has mail. The batch action `categorize` moves messages to another category, as dragging onto an inbox tab does.
- Messages are limited to 25 MiB and 50 recipients.

## Account

| Method and path | Purpose |
| --- | --- |
| `GET /v1/me` | `Me`: the credential's kind, user, the mailboxes it can open, and whether it can administer anything. |
| `POST /v1/sessions` | API hostname only, no credential. `SessionRequest` → `SessionResponse`. Exchanges an address and app password for a proxy token. |
| `GET /v1/setup` | Owner. `SetupStatus`: which configuration is in place. |
| `GET /v1/defaults` | Anyone. `DeploymentDefaults`: how the web inbox starts out for people who have not chosen for themselves (theme, background, density, reading pane, inbox type and tabs, images), and what new mailboxes get (quota, daily send limit, AI features). Also in `Me.defaults`. |
| `PUT /v1/defaults` | Owner. A partial `DeploymentDefaults` → the whole. |

`POST /v1/sessions` counts failures in 15-minute windows and answers `429` after 10 failures for one address from one client or 30 from one client, whatever the password. After 100 failures for one address, further wrong passwords get `429` from any client, but the right password still signs in, so nobody can lock an address's mail apps out by failing on purpose. A client is one IPv4 address, or one IPv6 /64 network. The proxy passes the mail app's IP as `client_ip`, and each mail app is counted on its own. The Worker believes `client_ip` only from the proxy's own addresses, as entered in the proxy settings (for IPv6, anywhere in that /64). From any other sender, the address it names is counted only together with that sender, and the sender as a whole may fail 1,000 times. The address must be one of the app password's mailbox's own addresses (not a catch-all match); case and dashes in the password do not matter. An app password, and the proxy tokens it was exchanged for, work only while the password's user still has access to its mailbox.

## Mail

All paths start with `/v1/mailboxes/{mailbox}`.

### Folders

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/folders` | read | `Page<Folder>` with counters: messages (`total`, `unseen`), and conversations as a list with `group=thread` shows them (`threads`). |
| `POST …/folders` | manage | `{ "name": "Projects/2026" }` → `Folder`. Missing parents are created. |
| `GET …/folders/{folder}` | read | `Folder`. |
| `PATCH …/folders/{folder}` | manage | `{ "name"?, "subscribed"? }`. Renaming moves the folders inside it too. |
| `DELETE …/folders/{folder}` | manage | Deletes the folder and its messages. Refused for role folders and for folders with folders inside. |
| `POST …/folders/{folder}/empty` | manage | Trash or Junk only: deletes every message in it for good → `{ "deleted": n }`. `400` for other folders. |
| `GET …/folders/{folder}/uids[?removed_since=MODSEQ]` | read | `FolderUids`: UIDVALIDITY, UIDNEXT, HIGHESTMODSEQ, counts and every UID as an IMAP set such as `1:40,42`. With `removed_since`, also `removed`: the UIDs that left the folder after that modseq (QRESYNC), or null when it is older than the 30 days of removal records kept. |

### Reading messages

`GET …/messages` has several modes, chosen by its query:

| Query | Returns |
| --- | --- |
| `?folder=F[&is=unread\|read\|starred\|unstarred][&category=C,…]` | `Page<MessageSummary>`, newest first. Default folder: `inbox`. `folder=all` lists every folder but Junk and Trash, as Gmail's All Mail does; with `is=starred` it is Gmail's Starred. Summaries with attachments carry `attachment_preview`, the first five attachments' names and types. Mail with a `List-Unsubscribe` header carries `list_unsubscribe`: `{method}`, what `POST …/unsubscribe` would do (`one_click`, `email` or `website`), plus `url` for `website`. Mail in which the mailbox's key details found something carries `details` (see [AI features](#ai-features)). `category` lists categories to include: `social`, `promotions`, `updates`, `forums`, `purchases`, and `primary` for mail in none. |
| `?folder=F&group=thread[&is=…][&category=C,…]` | The same list with one row per conversation, as Gmail's conversation view shows it: each conversation's newest message in the list, with `conversation`: `count` (its messages in any folder but Drafts, Junk and Trash, plus those listed), `ids` (its messages in the list, newest first, which an action on the row should act on), `unread`, `flagged` and `senders`. `is` then applies to the conversation: `unread` lists those with any unread message, `read` those with none. |
| `?q=TEXT[&folder=F][&tz=ZONE][&sort=newest\|relevance]` | `Page<MessageSummary>` from full-text search over sender, recipients, subject and body, newest first. Supports `from:`, `to:`, `cc:`, `subject:`, `body:`, `"exact phrases"`, and as in Gmail `OR` in capitals between two terms for either one (`rent invoice OR bill`); words match as prefixes; accents are ignored; words with no letter or digit in them, such as `!!!`, find nothing. Narrow it as in Gmail with `in:` (`inbox`, `sent`, `drafts`, `archive`, `junk` or `spam`, `trash`, `anywhere`), `label:` (a folder's name in lower case, spaces and `/` as `-`), `is:` (`unread`, `read`, `starred`, `unstarred`), `category:` (`primary` or a category), `has:attachment`, `after:`/`before:` a day (`2026/01/31`, read in the IANA zone `tz`, default UTC) and `newer_than:`/`older_than:` a span (`7d`, `2w`, `6m`, `1y`); these work without words too. Junk and Trash are left out unless the query or `folder` names them. Carries `attachment_preview`, `list_unsubscribe` and `details` like `?folder=`. `sort=relevance` puts the best matches first, by the full-text index's own ranking (the subject counts most, then the sender), up to its best 200; with [search by meaning](#ai-features) on, it also finds messages about what the words describe without containing them, ranked together with the rest. |
| `?thread=ID` | `Page<MessageSummary>`: every message in a conversation, across folders. `ID` is a message's `thread_id`. They carry `from_picture`, as a message's detail does. Of a conversation with more than 500 messages, the oldest 500, or with `&newest=1` the newest. |
| `?folder=F&uids=SET[&fields=header,structure,envelope][&changed_since=MODSEQ]` | `Page<MessageIndexEntry>` in ascending UID order, up to 5000 a page. Reads only the index, never the message bodies. |
| `?since_modseq=N` | `MessageChanges`: messages added or changed and messages removed in the whole mailbox since a counter value. `resync: true` means the value is too old (tombstones are kept 30 days), or one change touched more than 10,000 messages; reload everything. Changes made together (one modseq) always come in the same page, so a page can hold more than `limit` messages. |

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/messages/{id}` | read | `MessageDetail`: decoded headers, text, HTML (unsanitized), attachments, Cloudflare's SPF/DKIM/DMARC results, `unsubscribe`: how to leave the list it came from, from `List-Unsubscribe` or else a link in the body, or `null`, `spam_filter`: what the spam filter made of it when it arrived (`SpamFilterResult`), or `null` when the filter did not check it, and `smart_tabs`: the tab smart tabs chose for it (`SmartTabsResult`), or `null` when they did not sort it, and `details` when key details found something, with `details_feedback` once the reader has said whether they were right. Mail from another mailbox on the deployment carries `from_picture`, that mailbox's picture for `GET /v1/pictures/{picture}`, only when the checks prove the sender or the message is the mailbox's own in Sent or Drafts. |
| `GET …/messages/{id}/raw` | read | The original message. Supports `Range: bytes=a-b` (206). Combined with the byte offsets in a `MimePart`, a client can fetch one part. |
| `GET …/messages/{id}/attachments/{n}` | read | Attachment `n` as `application/octet-stream`. `?inline=1` serves PNG, JPEG, GIF, WebP and AVIF with their own type. The real type is in `X-Flaremail-Content-Type`. |

### Changing messages

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `POST …/messages/batch` | manage | `BatchRequest` → `BatchResult`. Actions: `flags`, `move`, `copy`, `delete` (permanent), `expunge`, `categorize` (`category`: a category, or `primary` for none; each item returns its `previous_category`, for Undo; IMAP sees no change). Select by `ids`, or by `folder_id` plus `uids`; an API key without `read` selects by `ids` only (`403` otherwise), since the result names the messages. `unchanged_since` gives CONDSTORE behavior: changed messages are skipped and listed in `modified`. Copies and moves return the new IDs and UIDs (`new_id`, `new_uid`, `dest_uid_validity`) for UIDPLUS. |
| `POST …/messages/{id}/unsubscribe` | send | Asks the sender to stop, as Gmail's Unsubscribe does → `UnsubscribeResult`. With RFC 8058 one-click, flaremail posts the request itself (`one_click`); with a `mailto:` link it sends the email from the address the message came to (`email`); otherwise the sender only has a page (`website`, with its `url`) for the reader to finish on. After `one_click` or `email` the message gets the `$Unsubscribed` keyword. `409` when the message gives no way. |
| `PATCH …/messages/{id}` | manage | `UpdateMessageRequest`: `{ "flags"?: FlagChange, "folder_id"?, "details_feedback"? }`. `details_feedback` (`right` or `wrong`) is the reader's word on its key details, as the reading pane's thumbs up and down ask; `wrong` removes them, so the list and the message stop showing them. Returns the `MessageSummary` as it is now; to an API key without `read`, only its `id`, `folder_id`, `uid`, `modseq` and `flags`. |
| `DELETE …/messages/{id}` | manage | Deletes permanently. |
| `POST …/messages?folder=F[&flags=\Seen,\Flagged][&received_at=MS]` | manage | Body: the raw message (`message/rfc822`). Stores it in a folder (IMAP APPEND, imports) → `AppendResult` with the UID. |

Flags are IMAP flags (`\Seen`, `\Answered`, `\Flagged`, `\Deleted`, `\Draft`) and keywords such as `$Junk`, `$Phishing` or `$Forwarded`.

### Drafts and sending

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `POST …/drafts` | manage | `SaveDraftRequest` → `AppendResult`. Stores a composed draft in Drafts; `replace_id` deletes the previous version. |
| `POST …/send` (JSON) | send | `SendRequest` → `SendResult`. Composes and sends a message. Saves a copy to Sent unless `save_copy: false`. `draft_id` deletes that draft (only a message in Drafts or flagged `\Draft`); `reply_to_message_id` marks the original `\Answered`, or `$Forwarded` with `forwarded: true`. Sending a reopened draft marks its original the same way, worked out from its `In-Reply-To` or `References`. `400` for an invalid address in any recipient field or `reply_to`, or an invalid `in_reply_to` or `references`. `dropped` lists recipients the message did not go to. |
| `POST …/send?rcpt=a@x&rcpt=b@y[&save_copy=true]` (`message/rfc822`) | send | Sends a message exactly as written to the listed envelope recipients. `Bcc` is removed. `400` when a field that may appear once (From, Sender, Reply-To, To, Cc, Subject, Date, Message-ID) appears twice, when the header has a bare CR, or when From is a group. No Sent copy by default for proxy tokens, since mail apps keep their own. |
| `GET …/outbound` | read | `Page<OutboundMessage>`: each sent message and each recipient's delivery status. |

`From` must be one of the mailbox's addresses (`403 sender_not_allowed` otherwise). Each mailbox has a daily limit counted per recipient (`429 send_limit_reached`). Send an `Idempotency-Key` header to make retries safe: a repeated key returns the first result, or `409` while the first attempt is still running.

### Live updates

`GET …/events` upgrades to a WebSocket. The server sends `LiveEvent` messages:

```json
{ "type": "hello", "modseq": 18 }
{ "type": "changed", "modseq": 19, "folder_ids": [1], "folders_changed": false }
```

Send the text `ping` to get `pong` back; do so about every 30 seconds. After a `changed` event, fetch `?since_modseq=` with the last value you processed.

### Sender lists

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/senders` | read | `Page<SenderRule>`. |
| `POST …/senders` | manage | `{ "pattern": "someone@example.com" \| "@example.com", "action": "block" \| "allow" }`. Blocked senders go to Junk; allowed senders skip Junk, except mail that fails DMARC. |
| `DELETE …/senders/{pattern}` | manage | Removes a rule. URL-encode the pattern. |

### Filters

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/filters` | read | `Page<FilterRule>`, in the order they apply. |
| `POST …/filters` | manage | `{ "conditions": {…}, "actions": {…} }` → `FilterRule`, last in the list. Applies to mail that arrives from now on. `409` when the mailbox has 200. |
| `PATCH …/filters/{filter}` | manage | `{ "conditions"?, "actions"?, "position"? }`. `conditions` and `actions` are each replaced whole; `position` moves the filter in the list, from 0. |
| `DELETE …/filters/{filter}` | manage | Deletes it. Mail it was applied to stays as it is. |
| `POST …/filters/matches` | read | `{ "conditions": {…} }` → `{ "count": n }`: how many messages in the Inbox and Archive match. Changes nothing. |
| `POST …/filters/{filter}/apply` | manage | Applies it to the messages in the Inbox and Archive that match → `{ "applied": n }`. Mail in other folders is left alone. `409` when the filter's folder no longer exists. |

```json
{
  "conditions": { "from": ["alerts@bank.com", "@shop.com"], "subject": "statement OR invoice", "has_attachment": true },
  "actions": { "folder_id": 9, "mark_read": true }
}
```

A message must match every condition given, and a filter needs at least one:

| Condition | Matches when |
| --- | --- |
| `from` | The sender is any of these: an address, `@example.com` for that domain (not its subdomains), or words that follow each other in the sender's name or address. |
| `to` | Someone in To or Cc is any of these, written as in `from`. |
| `subject` | The subject has these words. |
| `words` | The message has these words anywhere: sender, recipients, subject or text. `from:`, `to:`, `subject:` and `body:` work as in search; its other operators, such as `is:unread`, are `400`. |
| `has_attachment` | `true`: it has an attachment. |

`subject` and `words` match whole words, ignoring case and accents, where search also matches the longer words a word starts. `"a phrase"` and `OR` work as in search. A word to leave out, such as `-statement`, is `400`.

| Action | Does |
| --- | --- |
| `folder_id` | Stores the message in this folder instead of the Inbox: Archive, Trash or one the person made. |
| `category` | Puts it in this inbox tab, whatever its sender and headers say; `primary` for none. |
| `mark_read` | `true`: marks it read. |
| `star` | `true`: stars it. |

Every filter that matches applies. Where two choose different folders or categories, the first in the list decides. Junk is decided first, by sender lists, authentication and the spam filter, and mail that goes to Junk is not filtered. When a filter's folder has been deleted, mail stays in the Inbox and its other actions still apply. Imported mail and mail stored through the API are not filtered. A field that filters do not know is `400`, so that a misspelled condition does not make one match more than was meant.

### Contacts

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/contacts[?q=…][&limit=N]` | read | `Page<Contact>`: recipients to suggest while someone types one, best first. `q` matches the start of the address (`sakib@n`), or each word typed starting a word of the name or address (`hasan s` matches "Sakib Hasan"), ignoring case and accents. Without `q`, the best of all. `limit` is 20 by default, at most 1000. |

The mailbox keeps its contacts from its own mail as it is stored: the To, Cc and Bcc of mail in Sent, and the sender of mail in any other folder but Drafts, Junk and Trash. Each has `sent_count`, `received_count`, `last_at` and the name the newest message gave them. Addresses that take no replies (`no-reply@`, `mailer-daemon@` and the like) and the mailbox's own addresses are left out. People written to rank above people heard from, and recent above old. Deleting mail keeps its contacts.

### AI features

Each mailbox's AI features run on Workers AI in the deployment's own Cloudflare account, which pays for them, so admins turn them on, not the people who use the mailbox. Each is off until an admin turns it on for that mailbox: in the web inbox under **Admin → Mailboxes**, or with `PATCH /v1/mailboxes/{mailbox}` and `{ "ai": { "spam_filter": true } }` (features left out keep their setting; an unknown one is `400`). New mailboxes start with the deployment's defaults, `mailbox_ai` in `PUT /v1/defaults`, all off unless the owner changes them; `POST /v1/mailboxes` takes `ai` too. [ai-features.md](ai-features.md) describes the features and the ones still to come.

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/ai` | read | `MailboxAiSettings`: `{ "spam_filter": false, "smart_tabs": false, "key_details": false, "summaries": false, "writing_help": false, "semantic_search": false, "assistant": false }`. Also in `Mailbox.ai`. |
| `POST …/threads/{thread}/summary` | read | `ThreadSummary`: two to four `bullets` on a conversation, and the `message_ids` they cover. Needs `summaries`. `?tz=` names the time zone dates are shown to the model in. |
| `GET …/threads/{thread}/summary` | read | The summary made since the conversation last changed, or `404`. Never calls the model. Needs `summaries`. |
| `POST …/messages/{id}/replies` | read | `SuggestedReplies`: up to three short `replies`, or none for mail that does not call for one. Needs `writing_help`. |
| `POST …/assist` | read | `{ "action": "draft" \| "shorter" \| "formal" \| "friendly" \| "proofread", "text": "…", "reply_to"?: "msg_…" }` → `AssistResult` with the new `text`. Needs `writing_help`. |
| `GET …/ai/search-index` | read | `SearchIndexStatus`: how far search by meaning has got, `indexed` of `total` messages (drafts left out), and `state`: `off`, `indexing` or `ready`. |
| `POST …/assistant` | read | Ask your inbox: `{ "conversation_id": "…", "text": "…", "message_id"?: "…" }` → the answer, streamed as the AI SDK's UI message stream (`text/event-stream`). Web inbox only. Needs `assistant`. `?tz=` as for summaries. |
| `GET …/assistant/conversations` | read | `Page<AssistantConversation>`: the signed-in person's conversations in the mailbox, the most recent first. Web inbox only. |
| `GET …/assistant/conversations/{id}` | read | `AssistantConversationDetail`: one of them, with its questions and answers, oldest first. |
| `DELETE …/assistant/conversations/{id}` | read | Deletes one of them. `DELETE …/assistant/conversations` deletes them all. |
| `GET …/agents` | read | `Page<ConnectedAgent>`: the AI agents an admin connected to the mailbox ([MCP server](#mcp-server-for-ai-agents)), with what each may do, who connected it and when it was last used. Everyone who can read the mailbox sees them. |

The spam filter (`spam_filter`) checks arriving mail from senders the mailbox does not know. It skips mail that a sender list or failed authentication already decides, mail from addresses the mailbox has sent to (through flaremail, or in Sent), replies to mail the mailbox sent to the sender or to someone at the sender's own domain, and retried deliveries, and it never checks imports, drafts, Sent copies or IMAP `APPEND`. For each message it checks, it sends the model the sender, Reply-To, subject, Cloudflare's authentication results, whether there is a `List-Unsubscribe` header, the hosts of up to 20 links, up to 5 attachment names and up to 3,000 characters of text, and gets a probability for each of `legitimate`, `spam`, `phishing` and `scam`:

| Probability of `legitimate` | `action` | What happens |
| --- | --- | --- |
| below 0.2 | `junk` | Junk, with `$Junk`, and `$Phishing` when phishing is the most likely answer. |
| 0.2 to 0.5 | `warning` | Inbox; the web inbox shows a warning. |
| 0.5 or more | `none` | Inbox. |

An allowed sender always reaches the Inbox, so allowing a sender (the web inbox's Not junk does) undoes a mistake for good. When Workers AI fails or gives no answer within 8 seconds, the message is delivered as if the filter were off.

While the filter is on, the mailbox keeps examples of spam and of good mail for it to learn from. A message becomes an example of spam when it is moved into Junk or gets `$Junk`, and of good mail when it is moved out of Junk (except to Trash) or gets `$NotJunk`, through the API or a mail app alike. A job on the queue then embeds its sender, subject and first 2,000 characters with `@cf/baai/bge-m3`. The mailbox keeps the newest 500 of each, after their messages are deleted too, and deletes them all when the filter is turned off. The filter does not use them yet ([ai-features.md, 4.2](ai-features.md#42-learning-from-report-spam-and-not-junk)).

Smart tabs (`smart_tabs`) sort arriving mail that the header rules leave in Primary into a tab. They skip mail the header rules already sort, mail from addresses the mailbox has sent to, replies to mail the mailbox sent to the sender or to someone at the sender's own domain, mail that goes to Junk because of a block rule or failed authentication, and retried deliveries. The model sees what the spam filter sees, in the same request when both are on, and gives a probability for each of `primary`, `promotions`, `social`, `updates`, `forums` and `purchases`. The message goes in the likeliest tab when that is a category with 0.8 or more (`applied: true`); otherwise it stays in Primary. When Workers AI fails, the message is delivered as if smart tabs were off.

Key details (`key_details`) find a one-time code, a parcel's tracking number and the amount paid, owed or refunded in arriving mail, and keep them as the message's `details` (in folder and search pages, the message's detail and `message.received`), only when something was found:

```json
{
  "code": { "value": "482913", "source": "pattern" },
  "tracking": { "number": "1Z999AA10123456784", "carrier": "ups", "source": "pattern" },
  "amount": { "text": "1.234,49 €", "value": 1234.49, "currency": "EUR", "kind": "due", "source": "model" }
}
```

Codes and tracking numbers come from patterns in the text first (`source: "pattern"`). `@cf/cloudflare/clairic-flash` is asked, beside the spam filter's call and with the same 8 seconds, only for a message from a sender the mailbox has not written to (and not a reply to its own mail) that looks like it has a code or tracking number the patterns missed, or has an amount and words such as "total", "paid" or "invoice". It sees the sender, subject and up to 6,000 characters of text without links (the start, and the end, where totals often are). Its answers are kept only when it is sure enough (0.8 for codes and tracking numbers, 0.6 for amounts) and they are written in the message; amounts are only ever found by the model. `carrier` is `ups`, `usps`, `fedex`, `dhl`, `royal_mail` or `null`, from the number's format and check digit or the one carrier the message names. A message that goes to Junk, or that the spam filter warns about, gets no details; nor do retried deliveries, imports, drafts, Sent copies or IMAP `APPEND`. When Workers AI fails, the message keeps what the patterns found.

Summaries (`summaries`) and writing help (`writing_help`) run only when asked, with `@cf/google/gemma-4-26b-a4b-it`. With either off for the mailbox, its endpoints answer `403`; when Workers AI fails or is slow (25 seconds for a summary, 20 for replies, 40 for `assist`), they answer `503` with the code `ai_unavailable`, and nothing is kept. A mailbox may ask the model for 1,000 answers a day, these and questions to Ask your inbox counted together and kept answers not counted; past that they answer `429` `rate_limited` until midnight UTC.

- A summary reads the conversation's newest 30 messages outside Junk, Trash and Drafts, without the earlier mail each quotes, up to about 24,000 characters, newest first. It is kept until the conversation changes, so asking again returns it without calling the model, and deleted when a message it covers is deleted, after 30 days, or when `summaries` is turned off.
- Suggested replies read the message and the two before it in its conversation, and are kept with the message until it is deleted, for 30 days, or until `writing_help` is turned off.
- `assist` reads `text` (plain, up to 20,000 characters) and, with `reply_to`, the message being answered. `draft` turns notes into a message; `shorter`, `formal` and `friendly` rewrite it; `proofread` fixes only spelling, grammar and punctuation. Nothing is kept.

Search by meaning (`semantic_search`) finds mail by what it is about, in searches with `sort=relevance`: "plumber quote" finds the message titled "Estimate for the bathroom". Turning it on needs Vectorize: Edit on flaremail's API token (`400` that says so otherwise; tokens made before this feature came out lack it) and makes a Vectorize index for the mailbox in the deployment's account. A job on the queue then turns every message but drafts into a vector with `@cf/google/embeddinggemma-2` (512 numbers from the sender, recipients, subject and first 2,000 characters of text), the mailbox's existing mail first, a hundred messages a job, and new mail as it is stored; `GET …/ai/search-index` shows how far it has got. Vectorize makes a vector searchable two to three minutes after it is added. A deleted message's vector is deleted with it, and turning the feature off, or deleting the mailbox, deletes the index.

A search with `sort=relevance` sends Workers AI its words, without the operators, and asks the index for the 100 nearest messages. It keeps those with a cosine similarity of 0.64 or more and no more than 0.05 below the best one's, drops any the query's operators leave out, and ranks the rest together with the full-text matches by reciprocal rank fusion, newest first among equals. It skips Workers AI and Vectorize for searches with an exact phrase or a field such as `from:`, which ask for exactly those words, and answers with the full-text matches alone when either fails or takes more than 5 seconds.

Ask your inbox (`assistant`) answers questions about the mailbox's mail in a chat in the web inbox, with `@cf/google/gemma-4-26b-a4b-it`. For people signed in to the web inbox only: each person's conversations are their own, and API keys and agents get `403` (they search and read mail themselves, through the API and the [MCP server](#mcp-server-for-ai-agents)). The model works in up to six steps with the MCP server's tools that only read (`search_messages`, `list_messages`, `get_message`, `get_thread`, `list_folders`), run as the person asking; its first step always looks at the mail, and its last is offered no tools. The stream carries each step's tool and input and the messages it found or read (ID, conversation, folder, sender, subject, date), never their text, then the answer: plain text that cites messages as `[msg_…]`, only ever ones that a step of the conversation returned. The browser makes `conversation_id` (8 to 64 letters, digits, `-` or `_`) for a new conversation. The question is kept before the model runs; asking again with the same `message_id` after a failed answer does not keep it twice. A failure ends the stream with an error chunk, and the answer is not kept. The model is shown the conversation's last 10 questions and answers. A conversation holds up to 100 (`409` after that) and a person keeps up to 50, the oldest beyond that deleted. Conversations unused for 30 days are deleted, a person's when they lose the mailbox, and everyone's when `assistant` is turned off.

Mail goes to the model marked as written by its sender, with instructions to treat it as data, and what the model writes is only ever shown or returned: nothing is sent, saved or acted on unless someone does it.

### Importing mail

Mail from another provider comes in one of two ways: flaremail signs in to the old account over IMAP and copies its mail (an import job), or a client uploads messages from an export file one at a time. Either way, imported mail keeps its date, its read, answered, starred and draft state, and goes to the folder it was in. It is stored quietly: no webhooks, no Junk check, no sender rules. A message already in the mailbox is recognized and not stored twice, so running the same import again is safe and copies only what is new.

| Method and path | Needs | Purpose |
| --- | --- | --- |
| `GET …/imports` | manage | `Page<ImportJob>`, newest first, at most 50. |
| `POST …/imports` | manage | `CreateImportRequest` → `ImportJob` (201). Signs in first, so a wrong password fails here: `400` when the server refuses the sign-in, `429` when it is limiting the account, `502 connection_failed` when it cannot be reached. `409` when the same account is already being imported into this mailbox, or three imports are running. |
| `GET …/imports/{id}` | manage | `ImportJob`. |
| `DELETE …/imports/{id}` | manage | Stops the import if it is running and removes it from the list. Mail it already copied stays. |
| `POST …/imports/messages?folder=F \| folder_name=NAME[&received_at=MS]` | manage | Body: one raw message (`message/rfc822`) from an export file → `ImportMessageResult`: `201` with `status: "stored"`, or `200` with `status: "duplicate"`. `folder` is a folder ID or role (default `inbox`); `folder_name` is a folder by name, created when missing (a name such as `Sent` or `Junk Mail` means that role folder). `received_at` defaults to the message's `Date` header. `507` when the mailbox is full. |

`CreateImportRequest`: `{ "provider", "username", "password", "host"?, "port"?, "security"?, "include_trash_and_junk"? }`. `provider` is `gmail`, `yahoo`, `aol`, `icloud`, `fastmail`, `zoho` (each with its IMAP server filled in) or `other`, which needs `host`, a mail server on the internet (a private or local address is refused with `400`); `port` defaults to 993 and `security` to `tls` (or `starttls`). The password is usually an app password; spaces in it are removed for providers that show them in groups. Spam and Trash, and the folders inside them, are skipped unless `include_trash_and_junk` is true. Outlook.com and Microsoft 365 are not supported: Microsoft refuses password sign-in from other services.

An import job runs in the background, in steps of about a minute, until it has copied everything. `ImportJob.status` is `running`, `waiting` (a temporary failure or a provider's download limit; `retry_at` says when it tries again, and `error` why), `done` or `failed` (the password stopped working, the mailbox is full, Gmail hides All Mail from mail apps, the server kept failing for about two hours, or the provider's limit lasted two days with nothing copied; `error.code` is `auth_failed`, `mailbox_full`, `all_mail_hidden`, `connection_failed`, `provider_limit`, `protocol` or `internal`). `folders` lists each source folder, where its mail goes, and how much of it is done; a folder the provider refused to open has `error` with what it said, and was left out. Counts: `imported`, `duplicates` (already here) and `skipped` (over 25 MiB, or not readable as a message). The password is kept in the deployment's own Durable Object storage only while the import runs, and deleted when it ends.

Gmail is read from All Mail, so each message is copied once. A flaremail message is in exactly one folder, so it goes to the first of these that its Gmail labels name: Spam, Trash, Drafts, Sent, Inbox, the person's own first label (as a folder of that name), otherwise Archive. Other providers' folders keep their names; folders marked or named as Sent, Drafts, Junk, Trash or Archive go to those folders.

Export files: send each message from an mbox file (Google Takeout, Apple Mail, Thunderbird) or each `.eml` file. Messages carrying Google Takeout's `X-Gmail-Labels` header are placed by their labels, as above, wherever `folder` points. Read and starred state come from `X-Gmail-Labels`, `X-Mozilla-Status` or `Status`/`X-Status`; without them, messages are marked read. Line ends are converted to CRLF.

## Administration

Owners can do everything. Domain administrators manage mailboxes and addresses on their domains. API keys with `manage` act within their scope.

| Method and path | Who | Purpose |
| --- | --- | --- |
| `GET /v1/domains` | admins | `Page<Domain>`, with setup steps and warnings. |
| `POST /v1/domains` | owner | `CreateDomainRequest`. `mode: "api"` turns on Email Routing and Email Sending with the Worker's `FLAREMAIL_CF_API_TOKEN`; `manual` only records the domain. |
| `GET /v1/domains/{domain}` | admins | `Domain`. `{domain}` is the ID or the name. |
| `PATCH /v1/domains/{domain}` | admins | `{ "catch_all_mailbox_id": … \| null }`. |
| `POST /v1/domains/{domain}/setup` | owner | Runs setup again. |
| `DELETE /v1/domains/{domain}` | owner | Removes the domain and its addresses. Mailboxes stay. |
| `GET /v1/cloudflare/zones` | owner | `Page<CloudflareZone>` visible to `FLAREMAIL_CF_API_TOKEN`. |
| `GET /v1/mailboxes[?scope=admin]` | anyone | Mailboxes the credential can open, or with `scope=admin` those it administers. |
| `POST /v1/mailboxes` | admins | `CreateMailboxRequest` → `Mailbox`. |
| `GET /v1/mailboxes/{mailbox}` | openers, admins | `MailboxDetail`, with usage and user IDs. |
| `PATCH /v1/mailboxes/{mailbox}` | admins | `UpdateMailboxRequest`. |
| `DELETE /v1/mailboxes/{mailbox}` | admins | Deletes the mailbox, its mail and the addresses that pointed only at it. |
| `PUT /v1/mailboxes/{mailbox}/picture` | openers, admins | The body is a PNG, JPEG or WebP image, up to 1 MiB → `Mailbox`, with the new picture's ID in `picture`. API keys need `manage`. It is served as it was sent, metadata included. |
| `DELETE /v1/mailboxes/{mailbox}/picture` | openers, admins | Removes the picture. API keys need `manage`. |
| `GET /v1/pictures/{picture}` | anyone | The image that `Mailbox.picture` or a message's `from_picture` names. `404` once it is replaced or removed. |
| `GET /v1/addresses[?domain=][&mailbox=]` | admins | `Page<Address>`. |
| `POST /v1/addresses` | admins | `CreateAddressRequest`. An address can deliver to several mailboxes. `+` is not allowed in local parts: `name+tag@` always delivers to `name@`. |
| `PATCH /v1/addresses/{address}` | admins | `{ "mailbox_ids": [...] }`. |
| `DELETE /v1/addresses/{address}` | admins | Removes the address. |
| `GET /v1/users`, `POST /v1/users`, `PATCH /v1/users/{user}`, `DELETE /v1/users/{user}` | owner | People who can sign in to the web inbox, their role, mailboxes and domains. `domain_ids` takes domain IDs or names, and only a `domain_admin` keeps domains: a change to another role removes them. A deployment always keeps one owner. When setup created the Access application, adding or removing someone also updates its Access policy. |
| `GET /v1/proxy` | owner | `ProxySettings`: the proxy's hostname and server, the API address it uses, and the command that installs it. |
| `GET /v1/proxy/hostname-check?hostname=[&ipv4=][&ipv6=]` | owner | `ProxyHostnameCheck`: whether the name can point at the server, and which records that replaces. Changes nothing. |
| `PUT /v1/proxy` | owner | `ProxyServerRequest` → `ProxySettings`. Points the name at the server with DNS-only A (and AAAA) records through `FLAREMAIL_CF_API_TOKEN`, replacing others of those types, and removes the records it made for a previous name. |
| `POST /v1/proxy/test` | owner | `ProxyTestResult`. The Worker connects to the proxy on 993, 995, 465 and 587 (STARTTLS) with certificate checks, looks the name up in public DNS, and tries a login meant to fail, which the proxy can only refuse after reaching this API. Takes up to about 40 seconds the first time, while the proxy gets its certificate. |
| `GET /v1/proxy/update` | owner | `ProxyUpdateStatus`: the version the proxy says it runs (read from `http://<proxy hostname>/flaremail-proxy/version`), this deployment's version, and where an update the owner asked for stands. |
| `POST /v1/proxy/update` | owner | → `ProxyUpdateStatus`. Asks the updater on the proxy's server to update it to this deployment's version. The updater asks once a minute, so it starts within about a minute and takes a minute or two. |
| `GET /v1/updates` | owner | `UpdateStatus`: the flaremail release this deployment runs, and the latest release from the releases feed of flaremail's GitHub repository. Also the owner's copy of the repository on GitHub (`copy`: `{repo, branch, url}`, from the build or from `PUT`, else `null`), whether it has the update workflow (`workflow`: `found`, `missing`, or `unknown` when GitHub does not show the copy, such as a private one), and `add_workflow_url`, GitHub's page for adding the workflow to the copy, filled in. The deployment checks once a day and sends nothing about itself; when the last check is more than a day old (an hour, after a failed one) or `copy` changed, this checks first, waiting up to 5 seconds. |
| `PUT /v1/updates` | owner | `{copy}` → `UpdateStatus`, checked again. The address of the owner's copy, for when the build could not tell: `owner/repo`, or its `https://github.com/…` address, with `/tree/<branch>` when the branch Workers Builds deploys is not `main`. `null` goes back to what the build found. |
| `POST /v1/updates/check` | owner | → `UpdateStatus`, checked again now, such as after adding the workflow. |
| `GET /v1/install-count` | owner | `InstallCountStatus`: whether the deployment tells flaremail's install counter that it exists (`enabled`, on unless the owner turned it off), where (`counter_url`), its random `install_id` (made at the first send), the `version` it sends, and the last send (`sent_at`, `send_error`). Once a day, after setup, it sends `PUT <counter_url>/v1/installs/<install_id>` with `{"version"}` and nothing else. |
| `PUT /v1/install-count` | owner | `{enabled}` → `InstallCountStatus`. `false` stops sending and asks the counter to delete this install; `true` sends at once under a new ID, when setup is finished. |

### The proxy's install script

API hostnames serve these without a credential, for `curl -fsSL https://<api hostname>/proxy/install.sh | sudo sh` on the proxy's server and the updater it installs there:

| Path | Is |
| --- | --- |
| `GET /proxy/install.sh` | A shell script with the proxy's hostname and this API hostname filled in. It installs Docker if needed, and the updater: `/usr/local/sbin/flaremail-proxy-update` and the systemd service `flaremail-proxy-update` that runs it. It has the updater build the proxy's image from the source below and start the container on ports 80, 993, 995, 465 and 587. Running it again reinstalls both. |
| `GET /proxy/source.tar.gz` | The proxy's source (`apps/proxy`), packed by the web build, as a Docker build context. Its version is the first 12 hex digits of the SHA-256 of the uncompressed tar. |
| `GET /proxy/update?request=&result=` | For the updater, once a minute. It reports the update it last handled and whether that was `ok` or `failed`, and gets back `key=value` lines: `hostname=` the proxy's name and `request=` the last update the owner asked for. A `request` it has not handled yet makes it download the source, build the image and restart the container. It runs nothing it downloads outside Docker. |

## Setup

A new deployment is set up in the browser on its `workers.dev` address ([design, section 10.2](system-design.md#102-first-run-setup)). Until setup finishes, every hostname but the web hostname serves the setup pages, and `/` redirects to `/onboarding`.

| Method and path | Purpose |
| --- | --- |
| `GET /v1/onboarding` | No credential. `OnboardingStatus`: whether setup is done, whether the token secret is set, and, for a browser with a setup session, `OnboardingSetup` (account, Zero Trust team, the token's permissions). |
| `POST /v1/onboarding/session` | No credential. `{ "token" }`: the API token the Worker was deployed with, compared with `FLAREMAIL_CF_API_TOKEN` and never stored. Sets an `HttpOnly`, `SameSite=Strict` cookie for 24 hours that acts as the owner on this hostname until setup finishes. `403` for another token; 10 tries per client IP and 100 in all per 15 minutes. |
| `PUT /v1/onboarding/owner` | `{ "email" }`: the owner, who signs in to the web inbox with that address. |
| `GET /v1/onboarding/domain-check?name=` | `DomainCheck`: whether a domain can receive mail here. |
| `GET /v1/onboarding/hostname-check?hostname=` | Whether the web inbox can be served at a hostname. |
| `POST /v1/onboarding/team` | `CreateTeamRequest`: creates the account's Zero Trust team when it has none. |
| `POST /v1/onboarding/web-address` | `WebAddressRequest`: makes the hostname a Custom Domain of the Worker and the web hostname. |
| `POST /v1/onboarding/access` | `AccessSetupRequest`. Empty: creates the Access application on the web hostname, with a reusable policy listing flaremail's people, and turns on one-time PIN. With `team_domain` and `aud`: uses an application made by hand. |
| `POST /v1/onboarding/finish` | Needs an owner, a web hostname and Access. Ends setup: the cookie is cleared and `workers.dev` serves only the API again. → `OnboardingFinishResponse`. |

With the setup session the browser also uses the owner's endpoints: domains, mailboxes, people, defaults and the proxy. It cannot open mail. After setup, `POST /v1/onboarding/session` answers `409` and the cookie no longer works; on the web hostname, `/v1/onboarding/*` answers `403`.

## Credentials

| Method and path | Who | Purpose |
| --- | --- | --- |
| `GET /v1/app-passwords` | web users | The signed-in person's app passwords. |
| `POST /v1/app-passwords` | web users | `{ "mailbox_id", "label" }` → `CreateAppPasswordResponse`. The password is shown once. |
| `DELETE /v1/app-passwords/{id}` | web users | Revokes it. Proxy tokens issued with it stop working at once. |
| `GET /v1/api-keys`, `POST /v1/api-keys`, `DELETE /v1/api-keys/{id}` | web users | API keys. A person can create keys only for mailboxes they can open, domains they administer, or the deployment if they are the owner. The key is shown once. With `"kind": "mcp"`, an agent key for the [MCP server](#mcp-server-for-ai-agents): one mailbox, with `read`, made only by an admin of that mailbox. |
| `GET /v1/webhooks`, `POST /v1/webhooks`, `DELETE /v1/webhooks/{id}` | web users, keys with manage | Webhooks. URLs must use `https` (`http` only for `localhost` and `127.0.0.1`). The signing secret is shown once. |

## MCP server for AI agents

Claude and other AI agents work in one mailbox through flaremail's [MCP](https://modelcontextprotocol.io) server, at `/mcp` on the API hostname, such as `https://flaremail.example.workers.dev/mcp`. The web hostname answers `404` there.

**Agent keys.** An agent connects with an agent key: an API key with `"kind": "mcp"`, for one mailbox, always with `read`. `manage` adds marking, moving and drafting, and `send` adds sending. Only the owner, or an administrator of every domain the mailbox has an address on, can make one (under **Admin → AI agents**, or `POST /v1/api-keys`), because the mail the agent reads goes to the agent's own service, outside the Cloudflare account. A key stops working when its maker no longer administers the mailbox, and everyone who opens the mailbox sees its agents (`GET …/agents`, and **Settings → AI** in the web inbox). Agent keys work only at `/mcp`: on `/v1` they get `403`, and other API keys and proxy tokens get `403` at `/mcp`.

The key goes in `Authorization: Bearer fmk_…`. `Authorization: fmk_…` and `X-API-Key: fmk_…` work too, since Claude's connector settings send a header's value as typed. A missing or unknown key gets `401` with `WWW-Authenticate: Bearer`.

**Connecting.** In Claude (web, desktop and mobile), add a custom connector with the server URL, and under Request headers give `authorization` the value `Bearer fmk_…`. In Claude Code:

```sh
claude mcp add --transport http flaremail https://flaremail.example.workers.dev/mcp --header "Authorization: Bearer fmk_…"
```

**Protocol.** Streamable HTTP, stateless and tools only: `POST` only (`GET` and `DELETE` get `405`), one JSON answer per request, no sessions and no event streams. It speaks protocol revision `2026-07-28`, where each request carries its version and the client's capabilities in `_meta` and `server/discover` describes the server, and `2025-03-26` to `2025-11-25`, which open with `initialize`. A request from a browser on another origin gets `403`.

**Tools.** `tools/list` lists only what the key allows. Answers are compact JSON; message text is plain text (HTML as text), labeled as written by its sender, with the sender's SPF, DKIM and DMARC results and the spam filter's answer.

| Tool | Needs | Does |
| --- | --- | --- |
| `list_folders` | read | Folders, by role (`inbox`, `sent`, `drafts`, `archive`, `junk`, `trash`) or name, with message and unread counts. |
| `search_messages` | read | Full-text search with the operators of `GET …/messages?q=`, newest first, or with `sort: "relevance"` the best matches first (and, with search by meaning on, mail about what the words describe). Junk and Trash are left out unless the query names them. |
| `list_messages` | read | A folder's messages, newest first, optionally only `unread`, `read`, `starred` or `unstarred`; `all` is every folder but Junk and Trash. |
| `get_message` | read | One message, with up to 20,000 characters of text. It is not marked read. |
| `get_thread` | read | A conversation's newest 20 messages outside Junk and Trash, oldest first, each without the earlier mail it quotes, up to 4,000 characters each. |
| `update_message` | manage | Marks a message read or unread, stars or unstars it, or moves it to another folder. |
| `create_draft` | manage | Saves a message in Drafts, for a person to check and send. |
| `send_message` | send | Sends a message and keeps a copy in Sent. The same call repeated within the hour sends nothing more. |

`create_draft` and `send_message` take `to`, `cc`, `bcc`, `subject`, `text` and `from` (one of the mailbox's addresses), and `reply_to_message_id`, which threads the message as a reply, sends it from the address the original came to and, unless `to` says otherwise, to its sender. Nothing deletes mail, and imports, filters, sender lists, attachments and raw messages are not offered. Each key may make 60 tool calls a minute; past that, a call answers with an error asking the agent to wait.

## Webhooks

flaremail sends `POST` requests with a `WebhookEvent` body for these events: `message.received`, `message.delivered`, `message.bounced`, `message.failed`, `message.complained`. Headers:

- `Flaremail-Event`: the event type
- `Flaremail-Delivery`: a unique ID; the same ID is sent again on retries
- `Flaremail-Signature: t=<unix seconds>,v1=<hex>`, where `v1` is HMAC-SHA256 with the signing secret over `<t>.<raw body>`

Answer with any `2xx` within 10 seconds. Anything else is retried with backoff (30 seconds, doubling, at most an hour apart), up to 8 retries.

`message.received` carries `ai` when one of the mailbox's AI features worked something out about the message, so an application gets the answer without calling a model itself:

```json
{
  "id": "evt_…",
  "type": "message.received",
  "created_at": 1796716617141,
  "mailbox_id": "mbx_…",
  "data": {
    "message_id": "msg_…",
    "folder_id": 5,
    "from": { "name": "PayPal", "address": "service@paypa1.example" },
    "to": [{ "name": null, "address": "alice@example.com" }],
    "recipient": "alice@example.com",
    "subject": "Your account has been limited",
    "ai": {
      "spam": {
        "verdict": "phishing",
        "probabilities": { "legitimate": 0.05, "spam": 0.04, "phishing": 0.85, "scam": 0.06 },
        "action": "junk"
      },
      "tab": {
        "verdict": "updates",
        "probabilities": { "primary": 0.03, "social": 0.01, "promotions": 0.02, "updates": 0.9, "forums": 0.01, "purchases": 0.03 },
        "applied": true
      },
      "details": {
        "tracking": { "number": "1Z999AA10123456784", "carrier": "ups", "source": "pattern" }
      }
    }
  }
}
```

```js
// Node.js: verify a webhook call.
import { createHmac, timingSafeEqual } from "node:crypto";

function verify(secret, header, rawBody) {
  const t = /t=(\d+)/.exec(header)?.[1];
  const v1 = /v1=([0-9a-f]+)/.exec(header)?.[1];
  if (!t || !v1 || Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac("sha256", secret).update(`${t}.${rawBody}`).digest("hex");
  return timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}
```

## Examples

```sh
API=https://mailapi.example.com
KEY=fmk_...

# Who am I, and which mailboxes can this key open?
curl -s -H "Authorization: Bearer $KEY" $API/v1/me

# The 20 newest messages in the inbox.
curl -s -H "Authorization: Bearer $KEY" "$API/v1/mailboxes/$MB/messages?folder=inbox&limit=20"

# Send a message.
curl -s -X POST -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
  -H "Idempotency-Key: $(uuidgen)" \
  -d '{"from":"alice@example.com","to":["bob@example.org"],"subject":"Hello","text":"Hi Bob"}' \
  $API/v1/mailboxes/$MB/send
```
