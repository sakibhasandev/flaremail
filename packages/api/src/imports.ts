// Importing mail from another provider.

import type { Id, Millis } from "./common";

export type ImportProviderId = "gmail" | "yahoo" | "aol" | "icloud" | "fastmail" | "zoho" | "other";

/** A mail provider that flaremail can import from over IMAP, with its server settings. */
export interface ImportProvider {
  id: ImportProviderId;
  name: string;
  /** Empty for `other`. */
  host: string;
  port: number;
  security: ImportSecurity;
  /** What the provider calls the password a mail app signs in with. */
  password_label: string;
  /** The provider's page on making that password. */
  help_url: string | null;
}

/** `tls`: TLS from the start, usually port 993. `starttls`: plain, then STARTTLS, usually port 143. */
export type ImportSecurity = "tls" | "starttls";
export const IMPORT_PROVIDERS: readonly ImportProvider[] = [
  {
    id: "gmail",
    name: "Gmail or Google Workspace",
    host: "imap.gmail.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://support.google.com/accounts/answer/185833",
  },
  {
    id: "yahoo",
    name: "Yahoo Mail",
    host: "imap.mail.yahoo.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://help.yahoo.com/kb/SLN15241.html",
  },
  {
    id: "aol",
    name: "AOL Mail",
    host: "imap.aol.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://help.aol.com/articles/Create-and-manage-app-password",
  },
  {
    id: "icloud",
    name: "iCloud Mail",
    host: "imap.mail.me.com",
    port: 993,
    security: "tls",
    password_label: "App-specific password",
    help_url: "https://support.apple.com/en-us/102654",
  },
  {
    id: "fastmail",
    name: "Fastmail",
    host: "imap.fastmail.com",
    port: 993,
    security: "tls",
    password_label: "App password",
    help_url: "https://www.fastmail.help/hc/en-us/articles/360058752854-App-passwords",
  },
  {
    id: "zoho",
    name: "Zoho Mail",
    host: "imap.zoho.com",
    port: 993,
    security: "tls",
    password_label: "App-specific password",
    help_url: "https://www.zoho.com/mail/help/imap-access.html",
  },
  {
    id: "other",
    name: "Another IMAP server",
    host: "",
    port: 993,
    security: "tls",
    password_label: "Password",
    help_url: null,
  },
];

/** `POST /v1/mailboxes/{mailbox}/imports`. */
export interface CreateImportRequest {
  provider: ImportProviderId;
  /** The IMAP server. Defaults to the provider's; required for `other`. */
  host?: string;
  port?: number;
  security?: ImportSecurity;
  /** Usually the full email address. */
  username: string;
  /** An app password where the provider has them. Kept only until the import ends. */
  password: string;
  /** Also import the Trash and Junk (Spam) folders. Default false. */
  include_trash_and_junk?: boolean;
}

/**
 * `running`: working now. `waiting`: paused after a temporary problem or the
 * provider's download limit, and continues at `retry_at`. The rest are final.
 */
export type ImportStatus = "running" | "waiting" | "done" | "failed";

export type ImportErrorCode =
  | "auth_failed"
  | "connection_failed"
  | "provider_limit"
  | "mailbox_full"
  /** Gmail's settings hide All Mail, which the import reads, from mail apps. */
  | "all_mail_hidden"
  | "protocol"
  | "internal";

export interface ImportFolderProgress {
  /** The folder's name at the provider. */
  source: string;
  /** Where its mail goes: a flaremail folder name, or `By Gmail label` for Gmail's All Mail. */
  target: string;
  /** Messages in the folder when the import last looked. */
  total: number;
  /** Messages handled so far: imported, already there or skipped. */
  done: number;
  /** Set when the provider refused to open the folder, with what it said. The folder was left out, and the import went on. */
  error?: string;
}

export interface ImportJob {
  id: Id;
  mailbox_id: Id;
  provider: ImportProviderId;
  /** The account mail comes from, such as you@gmail.com. */
  account: string;
  host: string;
  status: ImportStatus;
  /** For `waiting`: when the import tries again. */
  retry_at: Millis | null;
  /** Messages stored by this import. */
  imported: number;
  /** Messages the mailbox already had, from an earlier import or delivery. */
  duplicates: number;
  /** Messages over 25 MiB, or that could not be read. */
  skipped: number;
  /** Messages in all the folders being imported. */
  total: number;
  folders: ImportFolderProgress[];
  /** Why it failed or is waiting. */
  error: { code: ImportErrorCode; message: string } | null;
  created_at: Millis;
  updated_at: Millis;
  finished_at: Millis | null;
}

/** `POST /v1/mailboxes/{mailbox}/imports/messages`: one message from a file. */
export interface ImportMessageResult {
  /** `duplicate`: the mailbox already has this message in that folder, so it was not stored again. */
  status: "stored" | "duplicate";
  /** The message's ID, when stored. */
  id: Id | null;
  folder_id: number | null;
}
