// Recipient suggestions: the contacts each mailbox keeps from its mail.

import { beforeAll, describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { contactMatches, type AppendResult, type Contact, type Mailbox, type Page } from "@flaremail/api";
import { addSighting, contactSightings } from "@flaremail/core/mailbox/contacts";
import { aliceMailbox, deliver, json, mime, textMessage, web, WEB } from "./helpers";

describe("matching what was typed", () => {
  const ariful = { name: "Ariful Hasan Sakib", address: "arifulhasansakib.me@gmail.com" };
  const sakib = { name: "Sakib Hasan", address: "sakib@nodeflare.dev" };

  it("matches the start of any word of the name or address", () => {
    expect(contactMatches(ariful, "sa")).toBe(true);
    expect(contactMatches(sakib, "sa")).toBe(true);
    expect(contactMatches(sakib, "node")).toBe(true);
    expect(contactMatches(ariful, "kib")).toBe(false);
  });

  it("needs every word typed, in any order", () => {
    expect(contactMatches(sakib, "hasan s")).toBe(true);
    expect(contactMatches(ariful, "hasan x")).toBe(false);
  });

  it("matches an address typed out, and ignores case and accents", () => {
    expect(contactMatches(sakib, "Sakib@Node")).toBe(true);
    expect(contactMatches(ariful, "sakib@node")).toBe(false);
    expect(contactMatches({ name: "Zoë Ångström", address: "z@x.test" }, "zoe ang")).toBe(true);
  });

  it("matches nothing for an empty query or punctuation alone", () => {
    expect(contactMatches(sakib, "  ")).toBe(false);
    expect(contactMatches(sakib, "@")).toBe(false);
  });
});

describe("who a message adds", () => {
  const people = {
    from: { name: "Bob", address: "Bob@People.test" },
    to: [{ name: "Carol", address: "carol@people.test" }, { name: null, address: "no-reply@shop.test" }],
    cc: [{ name: "carol@people.test", address: "CAROL@people.test" }],
    bcc: [{ name: null, address: "not an address" }],
  };

  it("takes the recipients of mail in Sent, once each, without no-reply or invalid addresses", () => {
    expect(contactSightings("sent", people)).toEqual([{ address: "carol@people.test", name: "Carol", sent: true }]);
  });

  it("takes the sender of other mail, and nobody from Drafts, Junk or Trash", () => {
    expect(contactSightings("inbox", people)).toEqual([{ address: "bob@people.test", name: "Bob", sent: false }]);
    expect(contactSightings(null, people)).toHaveLength(1);
    for (const role of ["drafts", "junk", "trash"] as const) expect(contactSightings(role, people)).toEqual([]);
  });

  it("keeps the newest name, and a known name when a message gives none", () => {
    let c = addSighting(undefined, { address: "b@x.test", name: "Bob", sent: false }, 100);
    c = addSighting(c, { address: "b@x.test", name: null, sent: true }, 200);
    expect(c).toEqual({ address: "b@x.test", name: "Bob", sent_count: 1, received_count: 1, last_at: 200 });
    // An older message, imported later, does not rename them.
    c = addSighting(c, { address: "b@x.test", name: "Old Bob", sent: false }, 50);
    expect(c.name).toBe("Bob");
    expect(c.last_at).toBe(200);
  });
});

describe("contacts", () => {
  let mailbox: Mailbox;
  const mb = () => `/v1/mailboxes/${mailbox.id}`;
  const contacts = async (query = "") => (await json<Page<Contact>>(web(`${mb()}/contacts${query}`))).items;
  const append = async (folder: string, lines: string[]) =>
    json<AppendResult>(
      exports.default.fetch(
        new Request(`${WEB}${mb()}/messages?folder=${folder}`, {
          method: "POST",
          headers: { Origin: WEB, "Content-Type": "message/rfc822" },
          body: mime([...lines, "", "hi", ""]),
        }),
      ),
    );

  beforeAll(async () => {
    ({ mailbox } = await aliceMailbox());
    await deliver(textMessage({ from: "Bob Stone <bob@people.test>" }), "bob@people.test", "alice@example.com");
    await deliver(textMessage({ from: "Bob Stone <bob@people.test>" }), "bob@people.test", "alice@example.com");
    await deliver(textMessage({ from: "Shop <no-reply@shop.test>" }), "no-reply@shop.test", "alice@example.com");
    // Mail from the mailbox itself, as a Gmail label imports a sent message.
    await append("archive", ["From: Alice <alice@example.com>", "To: bob@people.test", "Subject: mine"]);
    await append("sent", [
      "From: Alice <alice@example.com>",
      "To: Carol <carol@people.test>",
      "Cc: bob@people.test",
      "Bcc: Dave Smith <dave@people.test>",
      "Subject: plans",
    ]);
    await append("drafts", ["From: alice@example.com", "To: draftee@people.test", "Subject: not sent"]);
    await append("junk", ["From: Spammer <spammer@junk.test>", "To: alice@example.com", "Subject: win"]);
  });

  it("builds them from the mail a mailbox already has", async () => {
    // As a mailbox made before contacts has them: none, and never built.
    await runInDurableObject(env.MAILBOX.getByName(mailbox.id), (_obj, state) => {
      state.storage.sql.exec("DELETE FROM contacts");
      state.storage.sql.exec("DELETE FROM meta WHERE key = 'contacts_version'");
    });
    const all = await contacts();
    // Bob was written to once and wrote twice; Carol and Dave were written to once.
    expect(all.map((c) => c.address)).toEqual(["bob@people.test", "carol@people.test", "dave@people.test"]);
    expect(all[0]).toMatchObject({ name: "Bob Stone", sent_count: 1, received_count: 2 });
    expect(all[2]).toMatchObject({ name: "Dave Smith", sent_count: 1, received_count: 0 });
  });

  it("finds them by the start of a word of the name or address", async () => {
    expect((await contacts("?q=smi")).map((c) => c.address)).toEqual(["dave@people.test"]);
    expect((await contacts("?q=carol%40p")).map((c) => c.address)).toEqual(["carol@people.test"]);
    expect((await contacts("?q=people&limit=2")).map((c) => c.address)).toEqual(["bob@people.test", "carol@people.test"]);
    expect(await contacts("?q=alice")).toEqual([]);
    expect(await contacts("?q=zz")).toEqual([]);
  });

  it("keeps them as mail arrives and is sent", async () => {
    await deliver(textMessage({ from: "Erin <erin@people.test>" }), "erin@people.test", "alice@example.com");
    await deliver(textMessage({ from: "Bobby Stone <bob@people.test>" }), "bob@people.test", "alice@example.com");
    await append("sent", ["From: alice@example.com", "To: Dave <dave@people.test>, erin@people.test", "Subject: again"]);
    const all = await contacts();
    expect(all.find((c) => c.address === "bob@people.test")).toMatchObject({ name: "Bobby Stone", received_count: 3 });
    expect(all.find((c) => c.address === "dave@people.test")).toMatchObject({ name: "Dave", sent_count: 2 });
    expect(all.find((c) => c.address === "erin@people.test")).toMatchObject({ name: "Erin", sent_count: 1, received_count: 1 });
  });

  it("checks the limit", async () => {
    expect(await contacts("?limit=1")).toHaveLength(1);
    expect((await web(`${mb()}/contacts?limit=x`)).status).toBe(400);
  });
});
