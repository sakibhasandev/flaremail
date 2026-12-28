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
type ImportTarget = ImportFolder | { gmail_labels: true };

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

const SPECIAL_USE = new Map<string, FolderRole>([
  ["\\sent", "sent"],
  ["\\drafts", "drafts"],
  ["\\junk", "junk"],
  ["\\trash", "trash"],
  ["\\archive", "archive"],
]);

/** What flaremail calls its Junk and Trash folders, for the folders a provider keeps under its own. */
const ROLE_FOLDER_NAME = { junk: "Junk", trash: "Trash" } as const;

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

/** A planned folder with its place in the import order. */
type OrderedFolder = PlannedFolder & { order: number };

/** The role a folder's SPECIAL-USE attribute gives it, if any. */
function specialUse(f: ListedFolder): FolderRole | null {
  return f.attributes.map((a) => SPECIAL_USE.get(a)).find(Boolean) ?? null;
}

/** Junk and Trash, which are imported only when asked. */
function isTrashOrJunk(role: FolderRole | null): role is "junk" | "trash" {
  return role === "junk" || role === "trash";
}

/**
 * Plans a Gmail folder. All Mail holds every message except Spam and Trash,
 * with its labels; the label folders would only repeat it.
 */
function planGmailFolder(f: ListedFolder, includeTrashAndJunk: boolean): OrderedFolder | null {
  if (f.attributes.includes("\\all")) return { name: f.name, display: f.display, target: { gmail_labels: true }, order: 0 };
  const special = specialUse(f);
  if (isTrashOrJunk(special) && includeTrashAndJunk) {
    return { name: f.name, display: f.display, target: { role: special }, order: ROLE_ORDER[special]! };
  }
  return null;
}

/** A folder's role on servers other than Gmail: INBOX, then its special use, then its name. */
function folderRole(f: ListedFolder, clean: string | null): FolderRole | null {
  if (f.name.toUpperCase() === "INBOX") return "inbox";
  return specialUse(f) ?? (clean ? roleByName(clean) : null);
}

/**
 * The Trash or Junk folder that a folder is somewhere under, with the folder's own levels below
 * it, or null. Mail apps put deleted folders in Trash (`Trash/Old Projects`, `INBOX.Trash.Old`),
 * and such a folder has neither Trash's attribute nor its name. Each level above the folder is
 * given a role as the folder itself would be: from what the server listed for it, then by name.
 */
function underTrashOrJunk(f: ListedFolder, listed: ListedFolder[]): { role: "junk" | "trash"; below: string | null } | null {
  if (!f.delimiter) return null;
  const levels = f.name.split(f.delimiter);
  for (let n = 1; n < levels.length; n++) {
    const name = levels.slice(0, n).join(f.delimiter);
    const above = listed.find((l) => l.name === name) ?? { name, display: decodeFolderName(name), delimiter: f.delimiter, attributes: [] };
    const role = folderRole(above, cleanFolderName(above.display, above.delimiter));
    if (!isTrashOrJunk(role)) continue;
    // What cleanFolderName leaves of the levels below, without its special case for a leading INBOX.
    const rest = cleanFolderName(`x${f.delimiter}${decodeFolderName(levels.slice(n).join(f.delimiter))}`, f.delimiter);
    return { role, below: rest !== null && rest.length > "x/".length ? rest.slice("x/".length) : null };
  }
  return null;
}

/** Plans a folder on a server other than Gmail: a role folder, or one of the person's own. */
function planOtherFolder(f: ListedFolder, includeTrashAndJunk: boolean, listed: ListedFolder[]): OrderedFolder | null {
  // Virtual folders that show messages from other folders again.
  if (f.attributes.includes("\\all") || f.attributes.includes("\\flagged")) return null;
  const clean = cleanFolderName(f.display, f.delimiter);
  const role = folderRole(f, clean);
  if (isTrashOrJunk(role) && !includeTrashAndJunk) return null;
  if (role) return { name: f.name, display: f.display, target: { role }, order: ROLE_ORDER[role]! };
  // A folder inside Trash or Junk holds deleted mail or spam too: it comes along only when they do,
  // after the other folders, and under flaremail's Trash or Junk by name.
  const within = underTrashOrJunk(f, listed);
  if (within) {
    if (!includeTrashAndJunk) return null;
    const name = within.below === null ? null : `${ROLE_FOLDER_NAME[within.role]}/${within.below}`;
    const target: ImportTarget = name !== null && name.length <= 255 ? { name } : { role: within.role };
    return { name: f.name, display: f.display, target, order: ROLE_ORDER[within.role]! };
  }
  if (clean) return { name: f.name, display: f.display, target: { name: clean }, order: ROLE_ORDER.name! };
  return null;
}

/** Decides which source folders to import and where each one's mail goes. */
export function planFolders(listed: ListedFolder[], opts: { gmail: boolean; includeTrashAndJunk: boolean }): PlannedFolder[] {
  const plan = opts.gmail ? planGmailFolder : planOtherFolder;
  const planned: OrderedFolder[] = [];
  for (const f of listed) {
    if (f.attributes.includes("\\noselect") || f.attributes.includes("\\nonexistent")) continue;
    const p = plan(f, opts.includeTrashAndJunk, listed);
    if (p) planned.push(p);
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
const GMAIL_SYSTEM = new Map<string, "spam" | "trash" | "draft" | "sent" | "inbox" | "chat" | "ignore">([
  ["\\spam", "spam"],
  ["spam", "spam"],
  ["\\trash", "trash"],
  ["trash", "trash"],
  ["\\draft", "draft"],
  ["draft", "draft"],
  ["drafts", "draft"],
  ["\\sent", "sent"],
  ["sent", "sent"],
  ["sent mail", "sent"],
  ["\\inbox", "inbox"],
  ["inbox", "inbox"],
  ["chat", "chat"],
  ["chats", "chat"],
  ["\\important", "ignore"],
  ["important", "ignore"],
  ["\\starred", "ignore"],
  ["starred", "ignore"],
  ["unread", "ignore"],
  ["opened", "ignore"],
  ["archived", "ignore"],
]);

function isCategoryLabel(label: string): boolean {
  return /^(category |\\?category)/i.test(label) || /^\^smart/i.test(label);
}

/** The system labels that choose a role folder, in the order they win. */
const GMAIL_ROLES: [kind: string, role: FolderRole][] = [
  ["spam", "junk"],
  ["trash", "trash"],
  ["draft", "drafts"],
  ["sent", "sent"],
  ["inbox", "inbox"],
];

/** Sorts a message's labels into the kinds of system label it has and its first label of the person's own, as a folder name. */
function sortGmailLabels(labels: string[]): { kinds: Set<string>; own: string | null } {
  const kinds = new Set<string>();
  let own: string | null = null;
  for (const raw of labels) {
    const label = raw.trim();
    if (!label) continue;
    const kind = GMAIL_SYSTEM.get(label.toLowerCase());
    if (kind) {
      kinds.add(kind);
    } else if (!label.startsWith("\\") && !isCategoryLabel(label) && own === null) {
      own = cleanFolderName(label, "/");
    }
  }
  return { kinds, own };
}

/** Picks the one folder a Gmail message goes to from its labels. */
export function gmailFolder(labels: string[]): ImportFolder {
  const { kinds, own } = sortGmailLabels(labels);
  const system = GMAIL_ROLES.find(([kind]) => kinds.has(kind));
  if (system) return { role: system[1] };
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

const KEPT_FLAGS = new Map([
  ["\\seen", "\\Seen"],
  ["\\answered", "\\Answered"],
  ["\\flagged", "\\Flagged"],
  ["\\draft", "\\Draft"],
  ["$forwarded", "$Forwarded"],
]);

/** The flags worth keeping from the provider: read, answered, starred, draft and forwarded. */
export function importFlags(flags: string[]): string[] {
  const out = new Set<string>();
  for (const f of flags) {
    const kept = KEPT_FLAGS.get(f.toLowerCase());
    if (kept) out.add(kept);
  }
  return [...out];
}
