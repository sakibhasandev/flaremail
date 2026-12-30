// What the filter dialog holds, and how a filter reads in words.

import type { Category, FilterActions, FilterConditions, FilterRule, Folder } from "@flaremail/api";
import { folderPathLabel } from "./format";

/** The dialog's fields, as typed and picked. */
export interface FilterForm {
  /** Several are separated by commas. */
  from: string;
  to: string;
  subject: string;
  words: string;
  attachment: boolean;
  /** A folder's ID, or `inbox` to leave mail in the Inbox. */
  folder: string;
  /** `auto` to let flaremail choose. */
  category: Category | "primary" | "auto";
  read: boolean;
  star: boolean;
}

export const EMPTY_FILTER: FilterForm = {
  from: "",
  to: "",
  subject: "",
  words: "",
  attachment: false,
  folder: "inbox",
  category: "auto",
  read: false,
  star: false,
};

/** Splits what was typed in From or To at commas and semicolons outside quotes. `Ana <ana@x.com>`, as copied from a message, is the address. */
export function splitPeople(text: string): string[] {
  return (text.match(/(?:"[^"]*"|[^,;"])+/g) ?? [])
    .map((entry) => (/<([^<>\s]+@[^<>\s]+)>\s*$/.exec(entry)?.[1] ?? entry.replaceAll('"', "")).trim())
    .filter(Boolean);
}

/** The reverse of `splitPeople`: words with a comma of their own go in quotes. */
export function joinPeople(people: string[] = []): string {
  return people.map((p) => (/[,;]/.test(p) ? `"${p.replaceAll('"', "")}"` : p)).join(", ");
}

/** A filter as the dialog shows it for editing. */
export function filterForm({ conditions: c, actions: a }: Pick<FilterRule, "conditions" | "actions">): FilterForm {
  return {
    from: joinPeople(c.from),
    to: joinPeople(c.to),
    subject: c.subject ?? "",
    words: c.words ?? "",
    attachment: c.has_attachment ?? false,
    folder: a.folder_id === undefined ? "inbox" : String(a.folder_id),
    category: a.category ?? "auto",
    read: a.mark_read ?? false,
    star: a.star ?? false,
  };
}

/** The conditions typed, or null while there are none. */
export function formConditions(form: FilterForm): FilterConditions | null {
  const [from, to] = [splitPeople(form.from), splitPeople(form.to)];
  const [subject, words] = [form.subject.trim(), form.words.trim()];
  const conditions: FilterConditions = {
    ...(from.length && { from }),
    ...(to.length && { to }),
    ...(subject && { subject }),
    ...(words && { words }),
    ...(form.attachment && { has_attachment: true }),
  };
  return Object.keys(conditions).length ? conditions : null;
}

/** The actions picked, or null while there are none. */
export function formActions(form: FilterForm): FilterActions | null {
  const actions: FilterActions = {
    ...(form.folder !== "inbox" && { folder_id: Number(form.folder) }),
    ...(form.category !== "auto" && { category: form.category }),
    ...(form.read && { mark_read: true }),
    ...(form.star && { star: true }),
  };
  return Object.keys(actions).length ? actions : null;
}

/** The folder a filter moves mail to; null when it moves none, undefined when that folder is gone. */
export function filterFolder(actions: FilterActions, folders: Folder[]): Folder | null | undefined {
  return actions.folder_id === undefined ? null : folders.find((f) => f.id === actions.folder_id);
}

/** The folders a filter can move mail to: Archive, Trash and the person's labels. */
export function filterFolders(folders: Folder[]): Folder[] {
  return folders.filter((f) => !f.role || f.role === "archive" || f.role === "trash");
}

/** What a filter looks for, a phrase for each condition. */
export function describeConditions(c: FilterConditions): string[] {
  const any = (people: string[]) => people.join(" or ");
  return [
    c.from && `From ${any(c.from)}`,
    c.to && `To ${any(c.to)}`,
    c.subject !== undefined && `Subject has ${c.subject}`,
    c.words !== undefined && `Has ${c.words}`,
    c.has_attachment && "Has an attachment",
  ].filter((part): part is string => Boolean(part));
}

/** What a filter does, a phrase for each action. Moving to a folder since deleted is left out: `filterFolder` tells. */
export function describeActions(a: FilterActions, folders: Folder[], categoryLabel: (c: Category | "primary") => string): string[] {
  const folder = filterFolder(a, folders);
  return [
    folder && `Move to ${folderPathLabel(folder)}`,
    a.category && `Categorize as ${categoryLabel(a.category)}`,
    a.mark_read && "Mark as read",
    a.star && "Star",
  ].filter((part): part is string => Boolean(part));
}

/** `1 message`, `23 messages`. */
export function messageCount(n: number): string {
  return `${n.toLocaleString()} ${n === 1 ? "message" : "messages"}`;
}
