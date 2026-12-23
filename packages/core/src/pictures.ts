// Mailboxes' pictures, which the web inbox shows in place of a colored initial: for the mailbox
// itself, and on mail from one mailbox of this deployment to another.
//
// A picture is one file, under pictures/<mailbox_id>/<picture_id>, and the mailbox's row in the
// directory holds the ID. It is not under mailboxes/, where the daily sweep deletes every file
// that no message points at (queues/sweep.ts).

import { eq } from "drizzle-orm";
import type { EmailAddress, Id, PictureType } from "@flaremail/api";
import type { Platform } from "./platform";
import { getMailboxByPicture, mailboxPictures, type MailboxRow } from "./directory/directory";
import { mailboxes } from "./directory/schema";
import { normalizeAddress } from "./lib/address";
import { randomId } from "./lib/crypto";
import { badRequest } from "./lib/errors";
import { provesSender } from "./mail/auth-results";

const pictureKey = (mailboxId: string, picture: string) => `pictures/${mailboxId}/${picture}`;

/** What kind of image bytes are, by how they start, whatever a request calls them. Null for any other file, SVG among them, which can hold scripts. */
export function pictureType(bytes: Uint8Array): PictureType | null {
  const at = (offset: number, ...expected: number[]) => expected.every((b, i) => bytes[offset + i] === b);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  // "RIFF", the file's size, "WEBP".
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  return null;
}

/** Points a mailbox at its new picture, or at none, and deletes the one it had. */
async function replacePicture(env: Platform, mailbox: MailboxRow, picture: string | null): Promise<void> {
  await env.db.update(mailboxes).set({ picture }).where(eq(mailboxes.id, mailbox.id));
  if (!mailbox.picture) return;
  try {
    await env.files.delete(pictureKey(mailbox.id, mailbox.picture));
  } catch (err) {
    // Nothing shows it any more, and it goes with the mailbox at the latest.
    console.warn("Could not delete a mailbox's old picture", mailbox.id, err);
  }
}

export async function setPicture(env: Platform, mailbox: MailboxRow, bytes: Uint8Array): Promise<void> {
  const type = pictureType(bytes);
  if (!type) throw badRequest("A picture must be a PNG, JPEG or WebP image.");
  const picture = randomId("pic");
  await env.files.put(pictureKey(mailbox.id, picture), bytes, type);
  await replacePicture(env, mailbox, picture);
}

export async function removePicture(env: Platform, mailbox: MailboxRow): Promise<void> {
  if (mailbox.picture) await replacePicture(env, mailbox, null);
}

/** A picture some mailbox has now, or null. */
export async function readPicture(env: Platform, picture: string): Promise<{ bytes: ArrayBuffer; type: PictureType } | null> {
  const mailbox = await getMailboxByPicture(env.db, picture);
  const file = mailbox && (await env.files.get(pictureKey(mailbox.id, picture)));
  if (!file) return null;
  const bytes = await file.arrayBuffer();
  const type = pictureType(new Uint8Array(bytes));
  return type && { bytes, type };
}

/** Deletes a deleted mailbox's picture, and any that a change to it left behind. */
export async function deletePictures(env: Platform, mailboxId: string): Promise<void> {
  const { files } = await env.files.list({ prefix: pictureKey(mailboxId, "") });
  if (files.length) await env.files.delete(files.map((f) => f.key));
}

/**
 * The pictures to show on messages in a mailbox, by message ID: those of the mailboxes on this
 * deployment that the messages are from. Anyone can write one of its addresses in a From field,
 * and a familiar picture would make such a message more believable. So a message gets one only
 * when the receiving server's checks prove its sender, or when it is the mailbox's own mail.
 */
export async function senderPictures(
  env: Platform,
  mailboxId: string,
  messages: { id: Id; from: EmailAddress | null }[],
): Promise<Map<Id, Id>> {
  const senders = new Map<Id, string>();
  for (const m of messages) {
    const address = m.from && normalizeAddress(m.from.address);
    if (address) senders.set(m.id, address);
  }
  const pictures = await mailboxPictures(env.db, [...new Set(senders.values())]);
  const found = new Map<Id, Id>();
  const candidates = [...senders].filter(([, address]) => pictures.has(address)).map(([id]) => id);
  // Most mail is from elsewhere, and ends here.
  if (!candidates.length) return found;
  for (const { id, role, results } of await env.mailboxes.get(mailboxId).senderChecks(candidates, env.inbound.authServId)) {
    const address = senders.get(id)!;
    const sender = pictures.get(address)!;
    // Mail never arrives in these folders: only the mailbox's own people and apps put it there.
    const own = sender.mailbox_id === mailboxId && (role === "sent" || role === "drafts");
    if (own || provesSender(results, address)) found.set(id, sender.picture);
  }
  return found;
}
