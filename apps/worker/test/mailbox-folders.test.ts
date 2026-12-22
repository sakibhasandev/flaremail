// Renaming folders and changing their subscription: a folder's subfolders move
// with it, INBOX keeps its name, and a name can be neither taken nor inside itself.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import type { Folder, Mailbox, MessageChanges } from "@flaremail/api";
import { aliceMailbox, json, web } from "./helpers";

let mailbox: Mailbox;

beforeAll(async () => {
  ({ mailbox } = await aliceMailbox());
});

const mb = () => `/v1/mailboxes/${mailbox.id}`;
const create = (name: string) => json<Folder>(web(`${mb()}/folders`, { method: "POST", body: { name } }));
const update = (folder: number | string, body: { name?: string; subscribed?: boolean }) =>
  web(`${mb()}/folders/${folder}`, { method: "PATCH", body });
const list = async () => (await json<{ items: Folder[] }>(web(`${mb()}/folders`))).items;
const names = async () => (await list()).map((f) => f.name);
const byName = async (name: string) => (await list()).find((f) => f.name === name)!;
const changes = (since: number) => json<MessageChanges>(web(`${mb()}/messages?since_modseq=${since}`));

/** The error a request answered with. */
async function error(res: Promise<Response>): Promise<{ status: number; code: string; message: string }> {
  const r = await res;
  const body = (await r.json()) as { error: { code: string; message: string } };
  return { status: r.status, ...body.error };
}

describe("updating a folder", () => {
  it("renames a folder and the folders inside it, and says the folders changed", async () => {
    await create("Projects/Alpha");
    expect(await names()).toEqual(expect.arrayContaining(["Projects", "Projects/Alpha"]));
    const projects = await byName("Projects");
    const alpha = await byName("Projects/Alpha");
    const before = (await changes(0)).modseq;

    const renamed = await json<Folder>(update(projects.id, { name: " Work " }));
    expect(renamed).toMatchObject({ id: projects.id, name: "Work", subscribed: true });
    expect(renamed.highest_modseq).toBeGreaterThan(before);
    expect(await byName("Work/Alpha")).toMatchObject({ id: alpha.id, highest_modseq: renamed.highest_modseq });
    const after = await names();
    expect(after).not.toContain("Projects");
    expect(after).not.toContain("Projects/Alpha");
    expect((await changes(before)).folders_changed).toBe(true);
  });

  it("changes only the subscription when the name is the same, spaces aside", async () => {
    const receipts = await create("Receipts");
    expect(await json<Folder>(update(receipts.id, { name: "Receipts ", subscribed: false }))).toMatchObject({ name: "Receipts", subscribed: false });
    expect(await json<Folder>(update(receipts.id, { subscribed: true }))).toMatchObject({ name: "Receipts", subscribed: true });
    // Neither a name nor a subscription: only the folder list's modseq moves.
    const before = (await changes(0)).modseq;
    expect(await json<Folder>(update(receipts.id, {}))).toMatchObject({ name: "Receipts", subscribed: true });
    expect((await changes(before)).folders_changed).toBe(true);
  });

  it("keeps INBOX's name, and refuses a name inside the folder, a name taken, or a name it cannot use", async () => {
    expect(await error(update("inbox", { name: "Mail" }))).toEqual({ status: 400, code: "bad_request", message: "INBOX cannot be renamed." });
    // INBOX keeps its name when only its subscription changes.
    expect(await json<Folder>(update("inbox", { name: "INBOX", subscribed: true }))).toMatchObject({ name: "INBOX" });

    const work = await byName("Work");
    expect(await error(update(work.id, { name: "Work/Inside" }))).toEqual({
      status: 400,
      code: "bad_request",
      message: "A folder cannot be moved inside itself.",
    });
    expect(await error(update(work.id, { name: "Receipts" }))).toEqual({
      status: 409,
      code: "conflict",
      message: "A folder named Receipts already exists.",
    });
    expect(await error(update(work.id, { name: "Bad*Name" }))).toMatchObject({ status: 400, code: "bad_request" });
    expect(await error(update(work.id, { name: "inbox/Sub" }))).toEqual({ status: 400, code: "bad_request", message: "INBOX is reserved." });
    // A refused rename changes nothing.
    expect(await names()).toEqual(expect.arrayContaining(["Work", "Work/Alpha", "Receipts"]));
  });

  it("moves a folder into another one, which a name that only starts the same does not stop", async () => {
    const alpha = await byName("Work/Alpha");
    const work = await byName("Work");
    await create("Workshop");
    expect(await json<Folder>(update(alpha.id, { name: "Workshop/Alpha" }))).toMatchObject({ id: alpha.id, name: "Workshop/Alpha" });
    // `Workshop` starts with `Work` but is not inside it, so `Work` can move into it.
    expect(await json<Folder>(update(work.id, { name: "Workshop/Work" }))).toMatchObject({ name: "Workshop/Work" });
    expect(await names()).toEqual(expect.arrayContaining(["Workshop", "Workshop/Alpha", "Workshop/Work"]));
  });

  it("makes the folders above a new name that do not exist yet, as creating one does", async () => {
    const receipts = await byName("Receipts");
    const before = (await changes(0)).modseq;
    expect(await json<Folder>(update(receipts.id, { name: "Money/2026/Receipts" }))).toMatchObject({ id: receipts.id, name: "Money/2026/Receipts" });
    expect(await names()).toEqual(expect.arrayContaining(["Money", "Money/2026", "Money/2026/Receipts"]));
    expect((await byName("Money")).highest_modseq).toBeGreaterThan(before);
    // A refused rename makes none.
    expect(await error(update(receipts.id, { name: "Money/2026/Receipts/Nested/More" }))).toMatchObject({ status: 400 });
    expect(await names()).not.toContain("Money/2026/Receipts/Nested");
  });

  it("refuses a name that is not text", async () => {
    const work = await byName("Workshop");
    expect(await error(web(`${mb()}/folders/${work.id}`, { method: "PATCH", body: { name: 7 } }))).toMatchObject({ status: 400, code: "bad_request" });
  });

  it("answers 404 for a folder that does not exist", async () => {
    expect(await error(update(999_999, { name: "Nowhere" }))).toMatchObject({ status: 404, code: "not_found" });
  });
});
