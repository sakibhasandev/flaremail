// Filters: what they match and do as mail arrives, their order, Junk coming first, applying one
// to mail already there, and what the API refuses.
// Storage is shared by the tests in this file; each deletes the filters it made.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type {
  ApplyFilterResult,
  CreateApiKeyResponse,
  FilterActions,
  FilterConditions,
  FilterMatches,
  FilterRule,
  Folder,
  FolderUids,
  Mailbox,
  MessageChanges,
  MessageSummary,
  Page,
} from "@flaremail/api";
import { MAX_FILTERS } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { aliceMailbox, api, deliver, json, textMessage, web } from "./helpers";

const appEnv = env as unknown as Bindings;
let mailbox: Mailbox;
let finance: Folder;
let receipts: Folder;

const mb = () => `/v1/mailboxes/${mailbox.id}`;
const folder = (name: string) => json<Folder>(web(`${mb()}/folders`, { method: "POST", body: { name } }));
const filters = async () => (await json<Page<FilterRule>>(web(`${mb()}/filters`))).items;
const post = (body: unknown) => web(`${mb()}/filters`, { method: "POST", body });
const create = (conditions: FilterConditions, actions: FilterActions) => json<FilterRule>(post({ conditions, actions }));
const list = async (ref: string | number) => (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=${ref}&limit=500`))).items;
const matches = async (conditions: FilterConditions) =>
  (await json<FilterMatches>(web(`${mb()}/filters/matches`, { method: "POST", body: { conditions } }))).count;

let n = 0;
/** Delivers a message under a subject of its own, and returns where it went. */
async function arrive(opts: Parameters<typeof textMessage>[0] = {}): Promise<{ in: string; message: MessageSummary }> {
  const token = `unique${++n}`;
  const subject = `${opts.subject ?? "hello"} ${token}`;
  const from = /<(.+)>/.exec(opts.from ?? "")?.[1] ?? opts.from ?? "eve@sender.test";
  expect(await deliver(textMessage({ ...opts, subject }), from, "alice@example.com")).toBeNull();
  const all = (await json<Page<Folder>>(web(`${mb()}/folders`))).items;
  for (const f of all) {
    const message = (await list(f.id)).find((m) => m.subject === subject);
    if (message) return { in: f.role ?? f.name, message };
  }
  throw new Error("The message is in no folder.");
}

beforeAll(async () => {
  ({ mailbox } = await aliceMailbox());
  finance = await folder("Finance");
  receipts = await folder("Receipts");
});

afterEach(async () => {
  for (const f of await filters()) await web(`${mb()}/filters/${f.id}`, { method: "DELETE" });
});

describe("filtering mail as it arrives", () => {
  it("moves, marks read, stars and picks a tab", async () => {
    await create({ from: ["alerts@bank.test"] }, { folder_id: finance.id, mark_read: true, star: true });
    const filed = await arrive({ from: "City Bank <Alerts@Bank.test>" });
    expect(filed.in).toBe("Finance");
    expect(filed.message.flags).toEqual(["\\Seen", "\\Flagged"]);
    const other = await arrive({ from: "Someone <other@bank.test>" });
    expect(other.in).toBe("inbox");
    expect(other.message.flags).toEqual([]);

    await create({ from: ["other@bank.test"] }, { category: "updates" });
    expect((await arrive({ from: "other@bank.test" })).message.category).toBe("updates");
    await create({ from: ["news@shop.test"] }, { category: "primary" });
    const headers = ["List-Unsubscribe: <https://shop.test/u>"];
    expect((await arrive({ from: "news@shop.test", headers })).message.category).toBeNull();
    expect((await arrive({ from: "news@shop2.test", headers })).message.category).toBe("updates");
  });

  it("matches senders and recipients by address, domain or name", async () => {
    const cases: [FilterConditions, Parameters<typeof textMessage>[0], boolean][] = [
      [{ from: ["ana@people.test"] }, { from: "Ana <ana@people.test>" }, true],
      // Exact: not an address that only starts or ends the same.
      [{ from: ["ana@people.test"] }, { from: "Ana <anabel@people.test>" }, false],
      [{ from: ["ana@people.test"] }, { from: "ana@people.test <eve@evil.test>" }, false],
      [{ from: ["@people.test"] }, { from: "Bob <bob@people.test>" }, true],
      [{ from: ["@people.test"] }, { from: "Bob <bob@notpeople.test>" }, false],
      [{ from: ["City Bank"] }, { from: "Your city bank <x@y.test>" }, true],
      [{ from: ["City Bank"] }, { from: "Bank of City <x@y.test>" }, false],
      [{ from: ["zoe@people.test", "@shop.test"] }, { from: "a@shop.test" }, true],
      [{ to: ["alice+shop@example.com"] }, { to: "alice+shop@example.com" }, true],
      [{ to: ["alice+shop@example.com"] }, { to: "alice@example.com" }, false],
      [{ to: ["team@example.com"] }, { headers: ["Cc: Team <team@example.com>"] }, true],
      [{ to: ["@example.com"] }, { to: "Alice <alice@example.com>" }, true],
      [{ to: ["the team"] }, { headers: ["Cc: The Team <team@example.com>"] }, true],
    ];
    for (const [conditions, message, expected] of cases) {
      const rule = await create(conditions, { folder_id: finance.id });
      expect((await arrive(message)).in, JSON.stringify([conditions, message])).toBe(expected ? "Finance" : "inbox");
      await web(`${mb()}/filters/${rule.id}`, { method: "DELETE" });
    }
  });

  it("matches whole words, phrases and either of two", async () => {
    const cases: [FilterConditions, Parameters<typeof textMessage>[0], boolean][] = [
      [{ subject: "invoice" }, { subject: "Your INVOICE is ready" }, true],
      [{ subject: "art" }, { subject: "An article" }, false],
      [{ subject: "invoice" }, { subject: "hello", body: "an invoice" }, false],
      [{ subject: "monthly statement" }, { subject: "Statement, monthly" }, true],
      [{ subject: '"monthly statement"' }, { subject: "Statement, monthly" }, false],
      [{ subject: "invoice OR receipt" }, { subject: "Receipt" }, true],
      [{ subject: "from:ana" }, { from: "ana@people.test", subject: "hello" }, false],
      [{ subject: "Re: rent" }, { subject: "Re: rent" }, true],
      [{ words: "refund" }, { body: "Your refund is on its way." }, true],
      [{ words: "from:shop refund" }, { from: "shop@x.test", body: "a refund" }, true],
      [{ words: "from:shop refund" }, { from: "eve@x.test", body: "a shop refund" }, false],
      [{ words: "café" }, { body: "the cafe" }, true],
    ];
    for (const [conditions, message, expected] of cases) {
      const rule = await create(conditions, { folder_id: finance.id });
      expect((await arrive(message)).in, JSON.stringify([conditions, message])).toBe(expected ? "Finance" : "inbox");
      await web(`${mb()}/filters/${rule.id}`, { method: "DELETE" });
    }
  });

  it("needs every condition, attachments included", async () => {
    await create({ from: ["@bank.test"], subject: "statement", has_attachment: true }, { folder_id: finance.id });
    const attached = (subject: string) => ({
      from: "a@bank.test",
      subject,
      headers: ['Content-Type: application/pdf; name="s.pdf"', "Content-Disposition: attachment; filename=s.pdf"],
    });
    expect((await arrive(attached("statement"))).in).toBe("Finance");
    expect((await arrive(attached("news"))).in).toBe("inbox");
    expect((await arrive({ from: "a@bank.test", subject: "statement" })).in).toBe("inbox");
  });

  it("applies every filter that matches, the first one's folder and tab holding", async () => {
    const first = await create({ from: ["@bank.test"] }, { folder_id: finance.id, category: "updates" });
    const second = await create({ subject: "receipt" }, { folder_id: receipts.id, category: "purchases", star: true });
    expect((await filters()).map((f) => f.id)).toEqual([first.id, second.id]);
    const one = await arrive({ from: "a@bank.test", subject: "receipt" });
    expect(one.in).toBe("Finance");
    expect(one.message).toMatchObject({ category: "updates", flags: ["\\Flagged"] });

    await json(web(`${mb()}/filters/${second.id}`, { method: "PATCH", body: { position: 0 } }));
    expect((await filters()).map((f) => f.id)).toEqual([second.id, first.id]);
    const two = await arrive({ from: "a@bank.test", subject: "receipt" });
    expect(two.in).toBe("Receipts");
    expect(two.message.category).toBe("purchases");
  });

  it("never takes mail out of Junk, and leaves it unfiltered there", async () => {
    await create({ from: ["@blocked.test"] }, { folder_id: finance.id, mark_read: true, star: true });
    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "@blocked.test", action: "block" } }));
    const blocked = await arrive({ from: "a@blocked.test" });
    expect(blocked.in).toBe("junk");
    expect(blocked.message.flags).toEqual(["$Junk"]);
  });

  it("stores mail with new UIDs in the folder, and never shows it in the Inbox", async () => {
    await create({ from: ["@bank.test"] }, { folder_id: finance.id });
    const uids = (ref: string | number) => json<FolderUids>(web(`${mb()}/folders/${ref}/uids`));
    const inbox = await uids("inbox");
    const before = await uids(finance.id);
    const { message } = await arrive({ from: "a@bank.test" });
    expect(message.uid).toBe(before.uid_next);
    const after = await uids(finance.id);
    expect(after).toMatchObject({ total: before.total + 1, uid_next: before.uid_next + 1, highest_modseq: message.modseq });
    expect((await uids("inbox")).uids).toBe(inbox.uids);
    // A client that syncs learns of the new message, and of nothing that left the Inbox.
    const changes = await json<MessageChanges>(web(`${mb()}/messages?since_modseq=${message.modseq - 1}`));
    expect(changes.messages.map((m) => m.id)).toEqual([message.id]);
    expect(changes.removed).toEqual([]);
  });

  it("leaves mail in the Inbox once the folder is deleted, unless a later filter has one", async () => {
    const gone = await folder("Gone");
    const rule = await create({ from: ["@bank.test"] }, { folder_id: gone.id, star: true });
    await web(`${mb()}/folders/${gone.id}`, { method: "DELETE" });
    const kept = await arrive({ from: "a@bank.test" });
    expect(kept.in).toBe("inbox");
    expect(kept.message.flags).toEqual(["\\Flagged"]);
    expect((await web(`${mb()}/filters/${rule.id}/apply`, { method: "POST" })).status).toBe(409);
    await create({ from: ["@bank.test"] }, { folder_id: receipts.id });
    expect((await arrive({ from: "a@bank.test" })).in).toBe("Receipts");
  });

  it("delivers mail when a filter cannot be read", async () => {
    const rule = await create({ from: ["@bank.test"] }, { folder_id: finance.id });
    await runInDurableObject(appEnv.MAILBOX.getByName(mailbox.id), (_obj, state) => {
      state.storage.sql.exec("UPDATE filter_rules SET conditions = '{\"from\":5}' WHERE id = ?", rule.id);
    });
    await create({ from: ["@bank.test"] }, { star: true });
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const { in: where, message } = await arrive({ from: "a@bank.test" });
    expect(where).toBe("inbox");
    expect(message.flags).toEqual(["\\Flagged"]);
    expect(error).toHaveBeenCalledWith("Could not check a filter", rule.id, expect.anything());
    error.mockRestore();
  });
});

describe("applying a filter to mail already there", () => {
  it("counts and changes what matches in the Inbox and Archive, and no other folder", async () => {
    const from = "old@past.test";
    const [a, b, c, d] = [await arrive({ from }), await arrive({ from }), await arrive({ from }), await arrive({ from: "x@past.test" })];
    const move = (id: string, to: number) =>
      json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "move", ids: [id], to_folder_id: to } }));
    const archive = await json<Folder>(web(`${mb()}/folders/archive`));
    await move(b.message.id, archive.id);
    await move(c.message.id, receipts.id);
    expect(await matches({ from: [from] })).toBe(2);

    const rule = await create({ from: [from] }, { folder_id: finance.id, mark_read: true, category: "updates" });
    expect((await list("inbox")).map((m) => m.id)).toContain(a.message.id);
    expect(await json<ApplyFilterResult>(web(`${mb()}/filters/${rule.id}/apply`, { method: "POST" }))).toEqual({ applied: 2 });
    const filed = (await list(finance.id)).filter((m) => m.from?.address === from);
    expect(filed.map((m) => m.id).sort()).toEqual([a.message.id, b.message.id].sort());
    for (const m of filed) expect(m).toMatchObject({ flags: ["\\Seen"], category: "updates" });
    expect((await list(receipts.id)).find((m) => m.id === c.message.id)?.flags).toEqual([]);
    expect((await list("inbox")).map((m) => m.id)).toContain(d.message.id);
    expect(await matches({ from: [from] })).toBe(0);
  });

  it("works through more mail than one step holds", async () => {
    const { message } = await arrive({ from: "bulk@past.test", subject: "bulk" });
    await runInDurableObject(appEnv.MAILBOX.getByName(mailbox.id), (_obj, state) => {
      const { sql } = state.storage;
      const columns = [...sql.exec("SELECT name FROM pragma_table_info('messages')")].map((r) => String(r.name));
      const values = columns.map((c) => (c === "seq" ? "m.seq + n.value" : c === "id" ? "m.id || n.value" : c === "uid" ? "m.uid + n.value" : `m.${c}`));
      sql.exec(
        `INSERT INTO messages (${columns.join(", ")}) SELECT ${values.join(", ")} FROM messages m, json_each(?) n WHERE m.id = ?`,
        JSON.stringify(Array.from({ length: 1200 }, (_, i) => i + 1)),
        message.id,
      );
      sql.exec("INSERT INTO search (rowid, sender, recipients, subject, body) SELECT seq, 'bulk@past.test', '', 'bulk', '' FROM messages WHERE id LIKE ? AND id != ?", `${message.id}%`, message.id);
      sql.exec("UPDATE folders SET uid_next = uid_next + 1200 WHERE role = 'inbox'");
    });
    const rule = await create({ from: ["bulk@past.test"], subject: "bulk" }, { folder_id: receipts.id });
    expect(await matches(rule.conditions)).toBe(1201);
    expect(await json<ApplyFilterResult>(web(`${mb()}/filters/${rule.id}/apply`, { method: "POST" }))).toEqual({ applied: 1201 });
    expect(await matches(rule.conditions)).toBe(0);
  });
});

describe("the filters API", () => {
  it("creates, changes and deletes", async () => {
    const rule = await create({ from: [" Ana@People.test", "@Shop.test", "City Bank", "ana@people.test"] }, { star: true });
    expect(rule).toMatchObject({ id: expect.stringMatching(/^flt_/), conditions: { from: ["ana@people.test", "@shop.test", "City Bank"] } });
    const path = `${mb()}/filters/${rule.id}`;
    const changed = await json<FilterRule>(web(path, { method: "PATCH", body: { conditions: { subject: "hi" } } }));
    expect(changed).toMatchObject({ conditions: { subject: "hi" }, actions: { star: true }, created_at: rule.created_at });
    expect(changed.conditions).toEqual({ subject: "hi" });
    expect((await web(path, { method: "DELETE" })).status).toBe(204);
    expect((await web(path, { method: "DELETE" })).status).toBe(404);
    expect((await web(path, { method: "PATCH", body: { position: 0 } })).status).toBe(404);
    expect((await web(`${path}/apply`, { method: "POST" })).status).toBe(404);
  });

  it("refuses filters that would do nothing, or not what they say", async () => {
    const star = { star: true };
    const from = { from: ["a@b.test"] };
    const junk = await json<Folder>(web(`${mb()}/folders/junk`));
    const refused: [unknown, unknown][] = [
      [{}, star],
      [{ from: [] }, star],
      [{ has_attachment: false }, star],
      [undefined, star],
      [from, {}],
      [from, { star: false }],
      [from, undefined],
      // Misspelled, it would match every message with "hi".
      [{ form: ["a@b.test"], subject: "hi" }, star],
      [from, { star: true, forward_to: "x@y.test" }],
      [{ from: "a@b.test" }, star],
      [{ from: ["@"] }, star],
      [{ from: ["!!!"] }, star],
      [{ subject: "..." }, star],
      [{ words: "is:unread" }, star],
      [{ words: "bank -statement" }, star],
      [{ subject: '-"big sale"' }, star],
      [{ has_attachment: "yes" }, star],
      [from, { category: "nonsense" }],
      [from, { folder_id: "Finance" }],
      [from, { folder_id: 9999 }],
      [from, { folder_id: junk.id }],
    ];
    for (const [conditions, actions] of refused) {
      expect((await post({ conditions, actions })).status, JSON.stringify([conditions, actions])).toBe(400);
    }
    expect(await filters()).toEqual([]);
    // Dashes and numbers a subject may really have.
    expect((await post({ conditions: { subject: "Sale - 50% off" }, actions: star })).status).toBe(201);
  });

  it("lets read list and count, and only manage change", async () => {
    const key = async (permissions: string[]) =>
      (
        await json<CreateApiKeyResponse>(
          web("/v1/api-keys", { method: "POST", body: { label: permissions.join(), scope_type: "mailbox", scope_id: mailbox.id, permissions } }),
        )
      ).key;
    const reader = await key(["read"]);
    const body = { conditions: { subject: "hi" }, actions: { star: true } };
    expect((await api(reader, `${mb()}/filters`)).status).toBe(200);
    expect((await api(reader, `${mb()}/filters/matches`, { method: "POST", body: { conditions: body.conditions } })).status).toBe(200);
    expect((await api(reader, `${mb()}/filters`, { method: "POST", body })).status).toBe(403);
    const manager = await key(["read", "manage"]);
    const rule = await json<FilterRule>(api(manager, `${mb()}/filters`, { method: "POST", body }));
    for (const [method, path] of [["PATCH", ""], ["DELETE", ""], ["POST", "/apply"]] as const) {
      expect((await api(reader, `${mb()}/filters/${rule.id}${path}`, { method, body: method === "PATCH" ? { position: 0 } : undefined })).status).toBe(403);
    }
  });

  it("holds a limited number", async () => {
    await runInDurableObject(appEnv.MAILBOX.getByName(mailbox.id), (_obj, state) => {
      for (let i = 0; i < MAX_FILTERS; i++) {
        state.storage.sql.exec("INSERT INTO filter_rules VALUES (?, ?, '{\"subject\":\"zzz\"}', '{\"star\":true}', 0, 0)", `flt_${i}`, i);
      }
    });
    expect((await post({ conditions: { subject: "one more" }, actions: { star: true } })).status).toBe(409);
    expect((await arrive()).in).toBe("inbox");
  });
});
