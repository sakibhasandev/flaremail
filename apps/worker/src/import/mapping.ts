// Where imported mail goes: provider folders and Gmail labels to flaremail
// folders, and which flags come along.
//
// A flaremail message is in exactly one folder. Gmail's labels are not
// folders (one message can have several), so a Gmail message goes to one
// folder chosen in this order: Spam, Trash, Drafts, Sent, Inbox, its first
// label of the person's own, otherwise Archive.

import type { FolderRole } from "@flaremail/api";
import { decodeWords } from "../mail/mime";
import type { ImportFolder } from "../mailbox/types";
import { decodeFolderName, type ListedFolder } from "./imap";

export type { ImportFolder };

/** Where a source folder's mail goes. `gmail_labels`: decided per message from its labels. */
export type ImportTarget = ImportFolder | { gmail_labels: true };

export interface PlannedFolder {
  /** The name as the server sent it, used in commands. */
  name: string;
  /** The name for people to read. */
  display: string;
  target: ImportTarget;
}

/** Folder names that mean a role folder when the server does not mark them (compared in lower case). */
const ROLE_NAMES: Record<FolderRole, string[]> = {
  inbox: ["inbox"],
  sent: ["sent", "sent items", "sent messages", "sent mail", "sent-mail", "outbox/sent"],
  drafts: ["drafts", "draft"],
  junk: ["junk", "spam", "junk e-mail", "junk email", "junk mail", "bulk mail", "bulk"],
  trash: ["trash", "deleted", "deleted items", "deleted messages", "bin", "papierkorb"],
  archive: ["archive", "archives"],
};

const SPECIAL_USE: Record<string, FolderRole> = {
  "\\sent": "sent",
  "\\drafts": "drafts",
  "\\junk": "junk",
  "\\trash": "trash",
  "\\archive": "archive",
};

/** The order folders are imported in: Inbox first, Junk and Trash last. */
const ROLE_ORDER: Record<string, number> = { inbox: 0, sent: 1, drafts: 2, archive: 3, name: 4, junk: 5, trash: 6 };

/**
 * Turns a provider folder name into a flaremail one: levels separated by `/`,
 * no `INBOX/` prefix (Dovecot and Courier keep folders under INBOX), and
 * characters flaremail refuses replaced. Returns null when nothing is left.
 */
export function cleanFolderName(display: string, delimiter: string | null): string | null {
  let name = display;
  if (delimiter && delimiter !== "/") name = name.split("/").join("_").split(delimiter).join("/");
  name = name
    .replace(/[\x00-\x1f\x7f*%]/g, "_")
    .split("/")
    .map((level) => level.trim())
    .filter(Boolean)
    .join("/");
  if (/^inbox\//i.test(name)) name = name.slice("inbox/".length);
  if (!name || name.length > 255) return null;
  return name;
}

/** The role folder a plain folder name stands for, such as Sent Items for Sent. */
export function roleByName(name: string): FolderRole | null {
  const lower = name.toLowerCase();
  for (const [role, names] of Object.entries(ROLE_NAMES) as [FolderRole, string[]][]) {
    if (names.includes(lower)) return role;
  }
  return null;
}

/** Decides which source folders to import and where each one's mail goes. */
export function planFolders(listed: ListedFolder[], opts: { gmail: boolean; includeTrashAndJunk: boolean }): PlannedFolder[] {
  const planned: (PlannedFolder & { order: number })[] = [];
  const selectable = listed.filter((f) => !f.attributes.includes("\\noselect") && !f.attributes.includes("\\nonexistent"));
  for (const f of selectable) {
    const special = f.attributes.map((a) => SPECIAL_USE[a]).find(Boolean) ?? null;
    if (opts.gmail) {
      // All Mail holds every message except Spam and Trash, with its labels.
      // The label folders would only repeat it.
      if (f.attributes.includes("\\all")) {
        planned.push({ name: f.name, display: f.display, target: { gmail_labels: true }, order: 0 });
      } else if ((special === "junk" || special === "trash") && opts.includeTrashAndJunk) {
        planned.push({ name: f.name, display: f.display, target: { role: special }, order: ROLE_ORDER[special]! });
      }
      continue;
    }
    // Virtual folders that show messages from other folders again.
    if (f.attributes.includes("\\all") || f.attributes.includes("\\flagged")) continue;
    const clean = cleanFolderName(f.display, f.delimiter);
    const role: FolderRole | null =
      f.name.toUpperCase() === "INBOX" ? "inbox" : (special ?? (clean ? roleByName(clean) : null));
    if ((role === "junk" || role === "trash") && !opts.includeTrashAndJunk) continue;
    if (role) {
      planned.push({ name: f.name, display: f.display, target: { role }, order: ROLE_ORDER[role]! });
    } else if (clean) {
      planned.push({ name: f.name, display: f.display, target: { name: clean }, order: ROLE_ORDER.name! });
    }
  }
  planned.sort((a, b) => a.order - b.order || a.display.localeCompare(b.display));
  return planned.map(({ order: _order, ...p }) => p);
}

/** How a destination reads in progress reports. */
export function describeTarget(target: ImportTarget): string {
  if ("gmail_labels" in target) return "By Gmail label";
  if ("role" in target) return target.role === "inbox" ? "Inbox" : target.role[0]!.toUpperCase() + target.role.slice(1);
  return target.name;
}

// ---------------------------------------------------------------- Gmail labels

/** Gmail's system labels as IMAP (X-GM-LABELS) and Takeout (X-Gmail-Labels) name them, in lower case. */
const GMAIL_SYSTEM: Record<string, "spam" | "trash" | "draft" | "sent" | "inbox" | "chat" | "ignore"> = {
  "\\spam": "spam",
  spam: "spam",
  "\\trash": "trash",
  trash: "trash",
  "\\draft": "draft",
  draft: "draft",
  drafts: "draft",
  "\\sent": "sent",
  sent: "sent",
  "sent mail": "sent",
  "\\inbox": "inbox",
  inbox: "inbox",
  chat: "chat",
  chats: "chat",
  "\\important": "ignore",
  important: "ignore",
  "\\starred": "ignore",
  starred: "ignore",
  unread: "ignore",
  opened: "ignore",
  archived: "ignore",
};

function isCategoryLabel(label: string): boolean {
  return /^(category |\\?category)/i.test(label) || /^\^smart/i.test(label);
}

/** Picks the one folder a Gmail message goes to from its labels. */
export function gmailFolder(labels: string[]): ImportFolder {
  const kinds = new Set<string>();
  let own: string | null = null;
  for (const raw of labels) {
    const label = raw.trim();
    if (!label) continue;
    const kind = GMAIL_SYSTEM[label.toLowerCase()];
    if (kind) {
      kinds.add(kind);
    } else if (!label.startsWith("\\") && !isCategoryLabel(label) && own === null) {
      own = cleanFolderName(label, "/");
    }
  }
  if (kinds.has("spam")) return { role: "junk" };
  if (kinds.has("trash")) return { role: "trash" };
  if (kinds.has("draft")) return { role: "drafts" };
  if (kinds.has("sent")) return { role: "sent" };
  if (kinds.has("inbox")) return { role: "inbox" };
  if (own) {
    const role = roleByName(own);
    return role ? { role } : { name: own };
  }
  if (kinds.has("chat")) return { name: "Chats" };
  return { role: "archive" };
}

/** Decodes X-GM-LABELS values, which use the folder-name encoding. */
export function decodeGmailLabels(labels: string[]): string[] {
  return labels.map((l) => (l.startsWith("\\") ? l : decodeFolderName(l)));
}

/** Splits a Takeout `X-Gmail-Labels` header: comma-separated, possibly quoted or encoded. */
export function parseTakeoutLabels(header: string): string[] {
  const value = decodeWords(header.replace(/\r?\n[ \t]+/g, " "));
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (const ch of value) {
    if (ch === '"') quoted = !quoted;
    else if (ch === "," && !quoted) {
      out.push(current.trim());
      current = "";
    } else current += ch;
  }
  out.push(current.trim());
  return out.filter(Boolean);
}

/** The folder and flags for a message from a Google Takeout file. */
export function takeoutPlacement(header: string): { folder: ImportFolder; flags: string[] } {
  const labels = parseTakeoutLabels(header);
  const lower = new Set(labels.map((l) => l.toLowerCase()));
  const folder = gmailFolder(labels);
  const flags: string[] = [];
  if (!lower.has("unread")) flags.push("\\Seen");
  if (lower.has("starred")) flags.push("\\Flagged");
  if ("role" in folder && folder.role === "drafts") flags.push("\\Draft");
  return { folder, flags };
}

// ---------------------------------------------------------------- flags

const KEPT_FLAGS: Record<string, string> = {
  "\\seen": "\\Seen",
  "\\answered": "\\Answered",
  "\\flagged": "\\Flagged",
  "\\draft": "\\Draft",
  $forwarded: "$Forwarded",
};

/** The flags worth keeping from the provider: read, answered, starred, draft and forwarded. */
export function importFlags(flags: string[]): string[] {
  const out = new Set<string>();
  for (const f of flags) {
    const kept = KEPT_FLAGS[f.toLowerCase()];
    if (kept) out.add(kept);
  }
  return [...out];
}
