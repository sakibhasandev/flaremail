// Endpoints: importing mail.

import { IMPORT_ID } from "./shared";
import type { RouteDoc } from "./types";

export const IMPORT_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/imports",
    tag: "Imports",
    summary: "List imports",
    description: "The mailbox's import jobs, newest first, at most 50, in one page.",
    access: "manage",
    response: { type: "Page<ImportJob>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/imports",
    tag: "Imports",
    summary: "Start an import",
    description:
      "Signs in to another provider over IMAP and copies its mail in the background, in steps of about a minute, until it has copied everything. `provider` fills in the IMAP server (`other` needs `host`); `port` defaults to 993 and `security` to `tls`. Spam and Trash are skipped unless `include_trash_and_junk` is true. Imported mail keeps its date and state, goes to the folder it was in (Gmail's by its labels), and is stored quietly: no webhooks, no Junk check, no sender rules. Mail already in the mailbox is not stored twice, so running the same import again copies only what is new. It signs in first, so a wrong password fails here: `400` when the server refuses the sign-in, `429` when it is limiting the account, `502 connection_failed` when it cannot be reached. `409` when the same account is already being imported into this mailbox, or three imports are running in it. Outlook.com and Microsoft 365 are not supported.",
    access: "manage",
    body: { type: "CreateImportRequest" },
    response: { type: "ImportJob", status: 201 },
  },
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/imports/:id",
    tag: "Imports",
    summary: "Get an import",
    description:
      "`status` is `running`, `waiting` (after a temporary failure or a provider's download limit: `retry_at` says when it tries again, and `error` why), `done` or `failed` (`error.code` says why). `folders` shows each source folder, where its mail goes, and how much of it is done.",
    access: "manage",
    params: IMPORT_ID,
    response: { type: "ImportJob" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/imports/:id",
    tag: "Imports",
    summary: "Stop and remove an import",
    description: "Stops the import if it is running, deletes the password it kept, and removes it from the list. Mail it already copied stays.",
    access: "manage",
    params: IMPORT_ID,
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/imports/messages",
    tag: "Imports",
    summary: "Import a message from an export file",
    description:
      "Stores one message from an mbox file (Google Takeout, Apple Mail, Thunderbird) or an `.eml` file; send each message in its own request. Like an IMAP import, it keeps the message's date, stores it quietly, and recognizes a message the mailbox already has. Messages with Google Takeout's `X-Gmail-Labels` header go to the folder their labels name, wherever `folder` points. Read and starred state come from `X-Gmail-Labels`, `X-Mozilla-Status` or `Status`/`X-Status`; without them, messages are marked read. Line ends are converted to CRLF. `413` over 25 MiB, `507` when the mailbox is full.",
    access: "manage",
    query: [
      { name: "folder", type: "string", description: "The folder to store it in: its ID or role. Default `inbox`." },
      {
        name: "folder_name",
        type: "string",
        description:
          "A folder by name, used instead of `folder`, and created when missing. A name such as `Sent` or `Junk Mail` means that role folder.",
      },
      {
        name: "received_at",
        type: "integer",
        description: "When it arrived, in milliseconds since the epoch. Default: the message's `Date` header.",
      },
    ],
    body: { contentType: "message/rfc822", description: "One raw message." },
    response: { type: "ImportMessageResult", status: 201, description: "Stored: `status: \"stored\"`." },
    others: [
      { type: "ImportMessageResult", status: 200, description: "The mailbox already has the message: `status: \"duplicate\"`." },
    ],
  },

];
