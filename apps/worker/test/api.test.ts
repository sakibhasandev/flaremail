// The HTTP API end to end: hostnames and credentials, delivery, reading,
// flags and folders, app passwords and proxy tokens, API key scopes.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import { exports } from "cloudflare:workers";
import type {
  AppendResult,
  BatchResult,
  CreateApiKeyResponse,
  CreateAppPasswordResponse,
  EmptyFolderResult,
  Folder,
  FolderUids,
  Mailbox,
  Me,
  MessageChanges,
  MessageDetail,
  MessageIndexEntry,
  MessageSummary,
  Page,
  SessionResponse,
  UnsubscribeResult,
} from "@flaremail/api";
import { aliceMailbox, api, deliver, json, mime, textMessage, web } from "./helpers";

let mailbox: Mailbox;
let me: Me;

beforeAll(async () => {
  ({ me, mailbox } = await aliceMailbox());
});

const mb = () => `/v1/mailboxes/${mailbox.id}`;
const inbox = async () => (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox`))).items;

describe("hostnames and credentials", () => {
  it("makes the first person who matches OWNER_EMAIL the owner", () => {
    expect(me.credential).toBe("access");
    expect(me.is_owner).toBe(true);
    expect(me.user?.email).toBe("owner@example.com");
  });

  it("refuses changes from another site on the web hostname", async () => {
    const res = await web("/v1/domains", { method: "POST", body: { name: "evil.test" }, origin: "https://evil.test" });
    expect(res.status).toBe(403);
  });

  it("requires a bearer credential on the API hostname", async () => {
    expect((await api(null, "/v1/me")).status).toBe(401);
    expect((await api("fmk_nope", "/v1/me")).status).toBe(401);
  });

  it("does not hand out proxy tokens on the web hostname", async () => {
    expect((await web("/v1/sessions", { method: "POST", body: { address: "a@b.c", password: "x" } })).status).toBe(403);
  });
});

describe("receiving", () => {
  it("stores a message and indexes its structure", async () => {
    const raw = mime([
      "From: Bob <bob@sender.test>",
      "To: alice@example.com",
      "Subject: Report",
      "Message-ID: <report@sender.test>",
      "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=bounce@mail.sender.test; dkim=pass header.d=sender.test; dmarc=pass",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "See attached.",
      "--b",
      'Content-Type: text/csv; name="r.csv"',
      "Content-Disposition: attachment; filename=r.csv",
      "",
      "a,b",
      "--b--",
      "",
    ]);
    expect(await deliver(raw, "bob@sender.test", "alice+reports@example.com")).toBeNull();
    const [m] = await inbox();
    expect(m).toMatchObject({ subject: "Report", has_attachments: true, flags: [] });
    expect(m!.attachment_preview).toEqual([{ filename: "r.csv", content_type: "text/csv" }]);
    expect(m!.snippet).toBe("See attached.");
    expect(m!.id).toMatch(/^msg_[0-9a-z]{20}$/);

    const detail = await json<MessageDetail>(web(`${mb()}/messages/${m!.id}`));
    expect(detail.authentication).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
      mailed_by: "mail.sender.test",
      signed_by: "sender.test",
    });
    expect(detail.attachments).toMatchObject([{ index: 0, filename: "r.csv", content_type: "text/csv" }]);

    // The structure's offsets fetch one part with a Range request.
    const folders = await json<Page<Folder>>(web(`${mb()}/folders`));
    const inboxFolder = folders.items.find((f) => f.role === "inbox")!;
    const entries = await json<Page<MessageIndexEntry>>(web(`${mb()}/messages?folder=${inboxFolder.id}&uids=1:*&fields=structure,header`));
    const part = entries.items[0]!.structure!.parts![1]!;
    const raw2 = new Uint8Array(await (await web(`${mb()}/messages/${m!.id}/raw`)).arrayBuffer());
    const partial = new TextDecoder().decode(raw2.subarray(part.body_start, part.body_end));
    expect(partial).toBe("a,b");
    expect(entries.items[0]!.header).toContain("Subject: Report\r\n");
  });

  it("serves byte ranges of the raw message", async () => {
    const [m] = await inbox();
    const res = await web(`${mb()}/messages/${m!.id}/raw`);
    const all = new Uint8Array(await res.arrayBuffer());
    const ranged = await exports.default.fetch(
      new Request(`http://localhost${mb()}/messages/${m!.id}/raw`, { headers: { Range: "bytes=0-9" } }),
    );
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get("Content-Range")).toBe(`bytes 0-9/${all.length}`);
    expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(all.subarray(0, 10));
  });

  it("refuses unknown recipients and stores duplicates once", async () => {
    expect(await deliver(textMessage({ to: "nobody@example.com" }), "eve@sender.test", "nobody@example.com")).toBe("No such user here");
    const raw = textMessage({ subject: "twice" });
    await deliver(raw, "eve@sender.test", "alice@example.com");
    await deliver(raw, "eve@sender.test", "alice@example.com");
    expect((await inbox()).filter((m) => m.subject === "twice")).toHaveLength(1);
  });

  it("files mail that fails DMARC in Junk", async () => {
    const raw = textMessage({ subject: "phish", headers: ["Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail"] });
    await deliver(raw, "eve@sender.test", "alice@example.com");
    const junk = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=junk`));
    expect(junk.items.map((m) => m.subject)).toContain("phish");
    expect(junk.items[0]!.flags).toContain("$Junk");
  });

  it("threads replies with their original", async () => {
    const reply = mime([
      "From: alice@example.com",
      "To: bob@sender.test",
      "Subject: Re: Report",
      "Message-ID: <reply@example.com>",
      "In-Reply-To: <report@sender.test>",
      "",
      "Thanks",
      "",
    ]);
    await deliver(reply, "alice@example.com", "alice@example.com");
    const list = await inbox();
    const original = list.find((m) => m.subject === "Report")!;
    const thread = await json<Page<MessageSummary>>(web(`${mb()}/messages?thread=${original.thread_id}`));
    expect(thread.items.map((m) => m.subject).sort()).toEqual(["Re: Report", "Report"]);
  });

  it("lists a conversation as one row when grouped by thread", async () => {
    const list = await inbox();
    const original = list.find((m) => m.subject === "Report")!;
    const reply = list.find((m) => m.subject === "Re: Report")!;
    const grouped = async (is = "") =>
      (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&group=thread${is && `&is=${is}`}`))).items.filter(
        (m) => m.thread_id === original.thread_id,
      );

    const [row, ...rest] = await grouped();
    expect(rest).toEqual([]);
    expect(row!.id).toBe(reply.id);
    expect(row!.conversation).toEqual({
      count: 2,
      ids: [reply.id, original.id],
      unread: true,
      flagged: false,
      senders: [
        { name: "Bob", address: "bob@sender.test", unread: true },
        { name: null, address: "alice@example.com", unread: true },
      ],
    });
    // Ungrouped lists are unchanged.
    expect(list.filter((m) => m.thread_id === original.thread_id)).toHaveLength(2);

    // `is` applies to the conversation: one unread message keeps it out of `read`.
    const flags = (ids: string[], change: object) =>
      json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids, flags: change } }));
    await flags([reply.id], { add: ["\\Seen"] });
    expect((await grouped("unread")).map((m) => m.id)).toEqual([original.id]);
    expect(await grouped("read")).toEqual([]);
    await flags([original.id], { add: ["\\Seen"] });
    expect((await grouped("read")).map((m) => m.id)).toEqual([reply.id]);
    await flags([reply.id, original.id], { remove: ["\\Seen"] });

    const folders = await json<Page<Folder>>(web(`${mb()}/folders`));
    const box = folders.items.find((f) => f.role === "inbox")!;
    expect(box.threads!.total).toBe(box.total - 1);
  });

  it("finds messages by full-text search", async () => {
    const res = await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent("from:bob attached")}`));
    expect(res.items.map((m) => m.subject)).toEqual(["Report"]);
  });
});

describe("search operators", () => {
  it("narrows search with in:, label:, is: and category:, as Gmail does", async () => {
    const dmarcFail = "Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail";
    await deliver(textMessage({ subject: "op invoice one" }), "eve@sender.test", "alice@example.com");
    await deliver(textMessage({ subject: "op invoice two" }), "eve@sender.test", "alice@example.com");
    await deliver(textMessage({ subject: "op invoice junk", headers: [dmarcFail] }), "eve@sender.test", "alice@example.com");
    const bank = await json<Folder>(web(`${mb()}/folders`, { method: "POST", body: { name: "City Bank" } }));
    const one = (await inbox()).find((m) => m.subject === "op invoice one")!;
    const two = (await inbox()).find((m) => m.subject === "op invoice two")!;
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "move", ids: [one.id], to_folder_id: bank.id } }));
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [two.id], flags: { add: ["\\Flagged"] } } }));
    const find = async (q: string) =>
      (await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent(q)}`))).items
        .map((m) => m.subject)
        .filter((s) => s.startsWith("op "))
        .sort();

    // Junk and Trash only when asked for.
    expect(await find("op invoice")).toEqual(["op invoice one", "op invoice two"]);
    expect(await find("op invoice in:anywhere")).toEqual(["op invoice junk", "op invoice one", "op invoice two"]);
    // Operators work alone, as the search box shows them for each view.
    expect(await find("label:city-bank")).toEqual(["op invoice one"]);
    expect(await find('label:"City Bank" invoice')).toEqual(["op invoice one"]);
    expect(await find("in:spam")).toEqual(["op invoice junk"]);
    expect(await find("in:inbox is:starred")).toEqual(["op invoice two"]);
    expect(await find("in:inbox category:primary op")).toEqual(["op invoice two"]);
    // A message is in one folder; an unknown one matches nothing.
    expect(await find("in:inbox label:city-bank")).toEqual([]);
    expect(await find("label:nope invoice")).toEqual([]);
    // OR in capitals takes either term, and binds tighter than the terms around it, as in Gmail.
    expect(await find("op one OR two")).toEqual(["op invoice one", "op invoice two"]);
    expect(await find("op one OR nothing")).toEqual(["op invoice one"]);
    expect(await find("op junk OR two in:anywhere")).toEqual(["op invoice junk", "op invoice two"]);
    expect(await find("op one or two")).toEqual([]);
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [two.id], flags: { remove: ["\\Flagged"] } } }));
  });
});

describe("categories and list filters", () => {
  it("sorts incoming mail into categories, and lists and counts them", async () => {
    await deliver(textMessage({ from: "LinkedIn <notifications-noreply@linkedin.com>", subject: "cat social" }), "x@linkedin.com", "alice@example.com");
    await deliver(
      textMessage({ from: "Shop <deals@shop.test>", subject: "cat 40% off", headers: ["List-Unsubscribe: <https://shop.test/u>"] }),
      "deals@shop.test",
      "alice@example.com",
    );
    await deliver(textMessage({ subject: "cat personal" }), "eve@sender.test", "alice@example.com");
    const subjects = async (query: string) =>
      (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&${query}`))).items
        .map((m) => m.subject)
        .filter((s) => s.startsWith("cat "));
    expect(await subjects("category=social")).toEqual(["cat social"]);
    expect(await subjects("category=primary")).toEqual(["cat personal"]);
    expect(await subjects("category=primary,promotions")).toEqual(["cat personal", "cat 40% off"]);
    expect((await inbox()).find((m) => m.subject === "cat social")?.category).toBe("social");

    const folders = (await json<Page<Folder>>(web(`${mb()}/folders`))).items;
    const box = folders.find((f) => f.role === "inbox")!;
    expect(box.categories?.social).toEqual({ total: 1, unseen: 1, threads: { total: 1, unseen: 1 } });
    expect(folders.find((f) => f.role === "sent")!.categories).toBeUndefined();
    expect((await web(`${mb()}/messages?folder=inbox&category=junkmail`)).status).toBe(400);
  });

  it("lists only unread, read, starred or unstarred mail", async () => {
    const personal = (await inbox()).find((m) => m.subject === "cat personal")!;
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [personal.id], flags: { add: ["\\Flagged", "\\Seen"] } } }));
    const list = async (is: string) =>
      (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&is=${is}`))).items.map((m) => m.subject);
    expect(await list("starred")).toEqual(["cat personal"]);
    expect(await list("unstarred")).not.toContain("cat personal");
    expect(await list("read")).toContain("cat personal");
    expect(await list("unread")).not.toContain("cat personal");
    expect((await web(`${mb()}/messages?folder=inbox&is=new`)).status).toBe(400);
    // Starred across folders, as Gmail's Starred view lists it.
    const everywhere = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=all&is=starred`));
    expect(everywhere.items.map((m) => m.subject)).toContain("cat personal");
    expect(everywhere.items.every((m) => m.flags.includes("\\Flagged"))).toBe(true);
    // Later tests flag the newest inbox message and expect it to change.
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [personal.id], flags: { remove: ["\\Flagged", "\\Seen"] } } }));
  });

  it("moves mail to another inbox tab, as dragging onto one does", async () => {
    const promo = (await inbox()).find((m) => m.subject === "cat 40% off")!;
    const categorize = (category: string) =>
      web(`${mb()}/messages/batch`, { method: "POST", body: { action: "categorize", ids: [promo.id], category } });
    const moved = await json<BatchResult>(categorize("social"));
    expect(moved.items).toEqual([expect.objectContaining({ id: promo.id, previous_category: "promotions", modseq: promo.modseq })]);
    expect((await inbox()).find((m) => m.id === promo.id)?.category).toBe("social");
    const box = (await json<Page<Folder>>(web(`${mb()}/folders`))).items.find((f) => f.role === "inbox")!;
    expect(box.categories?.social?.total).toBe(2);

    // Primary is no category at all.
    expect((await json<BatchResult>(categorize("primary"))).items[0]!.previous_category).toBe("social");
    expect((await inbox()).find((m) => m.id === promo.id)?.category).toBeNull();
    expect((await categorize("junkmail")).status).toBe(400);
    await json(categorize("promotions"));
  });
});

describe("unsubscribing", () => {
  const find = async (subject: string) => (await inbox()).find((m) => m.subject === subject)!;

  it("offers the sender's page when it has only one", async () => {
    await deliver(
      textMessage({ subject: "unsub page", headers: ["List-Unsubscribe: <https://list.test/u/1>"] }),
      "news@list.test",
      "alice@example.com",
    );
    const m = await find("unsub page");
    // Lists say so from the header, for the button on the row.
    expect(m.list_unsubscribe).toEqual({ method: "website", url: "https://list.test/u/1" });
    const detail = await json<MessageDetail>(web(`${mb()}/messages/${m.id}`));
    expect(detail.unsubscribe).toEqual({ source: "header", url: "https://list.test/u/1", mailto: null, one_click: false });
    const res = await json<UnsubscribeResult>(web(`${mb()}/messages/${m.id}/unsubscribe`, { method: "POST" }));
    expect(res).toEqual({ method: "website", url: "https://list.test/u/1" });
    // Not done until the reader finishes on the page.
    expect((await json<MessageDetail>(web(`${mb()}/messages/${m.id}`))).flags).not.toContain("$Unsubscribed");
  });

  it("needs a key that can read the message as well as send", async () => {
    const m = await find("unsub page");
    const keyWith = async (permissions: string[]) =>
      (
        await json<CreateApiKeyResponse>(
          web("/v1/api-keys", { method: "POST", body: { label: "unsub", scope_type: "mailbox", scope_id: mailbox.id, permissions } }),
        )
      ).key;
    const sendOnly = await api(await keyWith(["send"]), `${mb()}/messages/${m.id}/unsubscribe`, { method: "POST" });
    expect(sendOnly.status).toBe(403);
    const both = await api(await keyWith(["read", "send"]), `${mb()}/messages/${m.id}/unsubscribe`, { method: "POST" });
    expect(both.status).toBe(200);
  });

  it("writes to the list from the address the message came to", async () => {
    await deliver(
      textMessage({ subject: "unsub mail", headers: ["List-Unsubscribe: <mailto:leave@list.test?subject=remove>"] }),
      "news@list.test",
      "alice@example.com",
    );
    const m = await find("unsub mail");
    expect(m.list_unsubscribe).toEqual({ method: "email" });
    const res = await json<UnsubscribeResult>(web(`${mb()}/messages/${m.id}/unsubscribe`, { method: "POST" }));
    expect(res).toEqual({ method: "email" });
    expect((await json<MessageDetail>(web(`${mb()}/messages/${m.id}`))).flags).toContain("$Unsubscribed");
  });

  it("refuses a message with no way to unsubscribe", async () => {
    await deliver(textMessage({ subject: "unsub none" }), "eve@sender.test", "alice@example.com");
    const m = await find("unsub none");
    expect(m.list_unsubscribe).toBeUndefined();
    expect((await json<MessageDetail>(web(`${mb()}/messages/${m.id}`))).unsubscribe).toBeNull();
    expect((await web(`${mb()}/messages/${m.id}/unsubscribe`, { method: "POST" })).status).toBe(409);
  });
});

describe("flags, folders and sync", () => {
  it("changes flags and reports what changed since a modseq", async () => {
    const before = await json<FolderUids>(web(`${mb()}/folders/inbox/uids`));
    const [m] = await inbox();
    const res = await json<BatchResult>(
      web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: [m!.id], flags: { add: ["\\Seen", "\\Flagged"] } } }),
    );
    expect(res.items[0]!.flags.sort()).toEqual(["\\Flagged", "\\Seen"]);
    const changes = await json<MessageChanges>(web(`${mb()}/messages?since_modseq=${before.highest_modseq}`));
    expect(changes.messages.map((x) => x.id)).toContain(m!.id);
    expect(changes.resync).toBe(false);
  });

  it("skips messages changed since a CONDSTORE modseq", async () => {
    const [m] = await inbox();
    const res = await json<BatchResult>(
      web(`${mb()}/messages/batch`, {
        method: "POST",
        body: { action: "flags", ids: [m!.id], flags: { remove: ["\\Flagged"] }, unchanged_since: 1 },
      }),
    );
    expect(res.modified).toEqual([m!.id]);
  });

  it("creates nested folders, moves messages with new UIDs, and expunges", async () => {
    const folder = await json<Folder>(web(`${mb()}/folders`, { method: "POST", body: { name: "Projects/2026" } }));
    const folders = (await json<Page<Folder>>(web(`${mb()}/folders`))).items.map((f) => f.name);
    expect(folders).toEqual(expect.arrayContaining(["Projects", "Projects/2026"]));

    const [m] = await inbox();
    const beforeMove = (await json<FolderUids>(web(`${mb()}/folders/inbox/uids`))).highest_modseq;
    const moved = await json<BatchResult>(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "move", ids: [m!.id], to_folder_id: folder.id } }));
    // The message keeps its ID; only its UID changes.
    expect(moved.items[0]).toMatchObject({ new_id: m!.id, new_uid: 1 });
    expect(moved.dest_uid_validity).toBe(folder.uid_validity);
    // For QRESYNC, the inbox reports the UID that left it, only when asked.
    const inboxUids = await json<FolderUids>(web(`${mb()}/folders/inbox/uids?removed_since=${beforeMove}`));
    expect(inboxUids.removed).toBe(String(m!.uid));
    expect((await json<FolderUids>(web(`${mb()}/folders/inbox/uids?removed_since=${inboxUids.highest_modseq}`))).removed).toBe("");

    const uids = await json<FolderUids>(web(`${mb()}/folders/${folder.id}/uids`));
    expect(uids.uids).toBe("1");
    expect(uids.removed).toBeUndefined();

    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "flags", folder_id: folder.id, uids: "1", flags: { add: ["\\Deleted"] } } }));
    await json(web(`${mb()}/messages/batch`, { method: "POST", body: { action: "expunge", folder_id: folder.id } }));
    const after = await json<FolderUids>(web(`${mb()}/folders/${folder.id}/uids?removed_since=${uids.highest_modseq}`));
    expect(after).toMatchObject({ total: 0, removed: "1" });
    expect((await web(`${mb()}/folders/${folder.id}/uids?removed_since=x`)).status).toBe(400);

    // A folder with children cannot be deleted; its child can.
    expect((await web(`${mb()}/folders/${(await json<Page<Folder>>(web(`${mb()}/folders`))).items.find((f) => f.name === "Projects")!.id}`, { method: "DELETE" })).status).toBe(409);
    expect((await web(`${mb()}/folders/${folder.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("appends raw messages to a folder", async () => {
    const res = await exports.default.fetch(
      new Request(`http://localhost${mb()}/messages?folder=archive&flags=${encodeURIComponent("\\Seen")}`, {
        method: "POST",
        headers: { Origin: "http://localhost", "Content-Type": "message/rfc822" },
        body: textMessage({ subject: "imported" }),
      }),
    );
    expect(res.status).toBe(201);
    const archive = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=archive`));
    expect(archive.items[0]).toMatchObject({ subject: "imported", flags: ["\\Seen"] });
  });
});

describe("app passwords and the proxy", () => {
  let password: string;

  it("exchanges an app password for a token that opens one mailbox", async () => {
    const created = await json<CreateAppPasswordResponse>(web("/v1/app-passwords", { method: "POST", body: { mailbox_id: mailbox.id, label: "phone" } }));
    password = created.password;
    expect(password).toMatch(/^[a-z2-9]{4}(-[a-z2-9]{4}){3}$/);

    const session = await json<SessionResponse>(
      api(null, "/v1/sessions", { method: "POST", body: { address: "ALICE@example.com", password: password.toUpperCase(), client_ip: "192.0.2.1" } }),
    );
    expect(session.mailbox.id).toBe(mailbox.id);
    expect(session.token).toMatch(/^fmp_/);

    const folders = await api(session.token, `${mb()}/folders`);
    expect(folders.status).toBe(200);
    expect((await api(session.token, "/v1/users")).status).toBe(403);
    expect((await api(session.token, "/v1/mailboxes/mbx_other/folders")).status).toBe(404);
  });

  it("refuses a wrong password and a catch-all login address", async () => {
    const wrong = await api(null, "/v1/sessions", { method: "POST", body: { address: "alice@example.com", password: "aaaa-bbbb-cccc-dddd", client_ip: "192.0.2.2" } });
    expect(wrong.status).toBe(401);
    const other = await api(null, "/v1/sessions", { method: "POST", body: { address: "nobody@example.com", password, client_ip: "192.0.2.2" } });
    expect(other.status).toBe(401);
  });

  it("throttles repeated failures from one client", async () => {
    let last = 0;
    // client_ip counts only from the proxy's own server, so these clients connect directly.
    for (let i = 0; i < 11; i++) {
      last = (
        await api(null, "/v1/sessions", {
          method: "POST",
          body: { address: "alice@example.com", password: "wrong" },
          headers: { "CF-Connecting-IP": "192.0.2.3" },
        })
      ).status;
    }
    expect(last).toBe(429);
    // Another client is not affected.
    const ok = await api(null, "/v1/sessions", {
      method: "POST",
      body: { address: "alice@example.com", password },
      headers: { "CF-Connecting-IP": "192.0.2.4" },
    });
    expect(ok.status).toBe(200);
  });
});

describe("API keys", () => {
  it("limit a key to its scope and permissions", async () => {
    const { key } = await json<CreateApiKeyResponse>(
      web("/v1/api-keys", { method: "POST", body: { label: "reader", scope_type: "mailbox", scope_id: mailbox.id, permissions: ["read"] } }),
    );
    expect((await api(key, `${mb()}/folders`)).status).toBe(200);
    const flag = await api(key, `${mb()}/messages/batch`, { method: "POST", body: { action: "flags", ids: ["msg_x"], flags: { add: ["\\Seen"] } } });
    expect(flag.status).toBe(403);
    const send = await api(key, `${mb()}/send`, { method: "POST", body: { from: "alice@example.com", to: ["x@y.test"], subject: "s", text: "t" } });
    expect(send.status).toBe(403);
    // Keys are refused on the web hostname: there only Access counts.
    const viaWeb = await exports.default.fetch(
      new Request("http://localhost/v1/me", { headers: { Authorization: `Bearer ${key}` } }),
    );
    expect(((await viaWeb.json()) as Me).credential).toBe("access");
  });

  it("rejects a scope ID on a deployment-wide key", async () => {
    const res = await web("/v1/api-keys", { method: "POST", body: { label: "x", scope_type: "deployment", scope_id: "dom_x", permissions: ["read"] } });
    expect(res.status).toBe(400);
  });
});

describe("sending", () => {
  it("checks the From address against the mailbox", async () => {
    const res = await web(`${mb()}/send`, { method: "POST", body: { from: "ceo@example.com", to: ["bob@sender.test"], subject: "s", text: "t" } });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe("sender_not_allowed");
  });

  it("refuses more than 50 recipients", async () => {
    const to = Array.from({ length: 51 }, (_, i) => `r${i}@sender.test`);
    const res = await web(`${mb()}/send`, { method: "POST", body: { from: "alice@example.com", to, subject: "s", text: "t" } });
    expect(res.status).toBe(400);
  });

  it("saves drafts and replaces them", async () => {
    const first = await json<{ id: string }>(web(`${mb()}/drafts`, { method: "POST", body: { to: ["bob@sender.test"], subject: "draft", text: "v1" } }));
    const second = await json<{ id: string }>(
      web(`${mb()}/drafts`, { method: "POST", body: { to: ["bob@sender.test"], subject: "draft", text: "v2", replace_id: first.id } }),
    );
    const drafts = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=drafts`));
    expect(drafts.items.map((d) => d.id)).toEqual([second.id]);
    expect(drafts.items[0]!.flags).toEqual(expect.arrayContaining(["\\Draft", "\\Seen"]));
  });
});

describe("mailbox removal", () => {
  it("deletes the mailbox and frees its address", async () => {
    const tmp = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Tmp", address: "tmp@example.com" } }));
    expect(await deliver(textMessage({ to: "tmp@example.com" }), "eve@sender.test", "tmp@example.com")).toBeNull();
    expect((await web(`/v1/mailboxes/${tmp.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await deliver(textMessage({ to: "tmp@example.com" }), "eve@sender.test", "tmp@example.com")).toBe("No such user here");
  });
});

describe("search filters and emptying Trash", () => {
  const DAY = 86_400_000;
  const append = (raw: Uint8Array, folder: string, receivedAt: number) =>
    json<AppendResult>(
      exports.default.fetch(
        new Request(`http://localhost${mb()}/messages?folder=${folder}&received_at=${receivedAt}`, {
          method: "POST",
          headers: { Origin: "http://localhost", "Content-Type": "message/rfc822" },
          body: raw,
        }),
      ),
    );
  const find = async (q: string, tz?: string) =>
    (await json<Page<MessageSummary>>(web(`${mb()}/messages?q=${encodeURIComponent(q)}${tz ? `&tz=${encodeURIComponent(tz)}` : ""}`))).items
      .map((m) => m.subject)
      .filter((s) => s.startsWith("flt "))
      .sort();

  it("narrows search by attachment and by when mail came, as the filter chips do", async () => {
    await append(textMessage({ subject: "flt old" }), "trash", Date.UTC(2025, 0, 15, 12));
    await append(textMessage({ subject: "flt new" }), "trash", Date.now() - DAY);
    const attached = mime([
      "From: Bob <bob@sender.test>",
      "To: alice@example.com",
      "Subject: flt attached",
      `Message-ID: <flt-attached.${Date.now()}@sender.test>`,
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "See attached.",
      "--b",
      'Content-Type: text/csv; name="r.csv"',
      "Content-Disposition: attachment; filename=r.csv",
      "",
      "a,b",
      "--b--",
      "",
    ]);
    await append(attached, "trash", Date.now() - 2 * DAY);

    expect(await find("in:trash has:attachment")).toEqual(["flt attached"]);
    expect(await find("in:trash older_than:1y")).toEqual(["flt old"]);
    expect(await find("in:trash newer_than:7d")).toEqual(["flt attached", "flt new"]);
    expect(await find("in:trash has:attachment newer_than:1d")).toEqual([]);
    expect(await find("in:trash after:2025/01/15 before:2025/01/16")).toEqual(["flt old"]);
    // Days are read in the time zone given: 12:00 UTC on the 15th is already the 16th at UTC+14.
    expect(await find("in:trash after:2025/01/15 before:2025/01/16", "Pacific/Kiritimati")).toEqual([]);
    expect(await find("in:trash after:2025/01/16 before:2025/01/17", "Pacific/Kiritimati")).toEqual(["flt old"]);
    // Search leaves Trash out unless asked, filters or not.
    expect(await find("has:attachment newer_than:7d")).toEqual([]);
    expect((await web(`${mb()}/messages?q=x&tz=Mars%2FOlympus`)).status).toBe(400);
  });

  it("empties Trash and Junk for good, and refuses other folders", async () => {
    const trash = await json<Folder>(web(`${mb()}/folders/trash`));
    expect(trash.total).toBeGreaterThanOrEqual(3);
    expect((await web(`${mb()}/folders/inbox/empty`, { method: "POST" })).status).toBe(400);
    expect(await json<EmptyFolderResult>(web(`${mb()}/folders/trash/empty`, { method: "POST" }))).toEqual({ deleted: trash.total });
    expect((await json<Folder>(web(`${mb()}/folders/trash`))).total).toBe(0);
    expect(await find("in:trash")).toEqual([]);
    expect(await json<EmptyFolderResult>(web(`${mb()}/folders/trash/empty`, { method: "POST" }))).toEqual({ deleted: 0 });

    // The junk delivered for the search operators above.
    const junk = await json<Folder>(web(`${mb()}/folders/junk`));
    expect(junk.total).toBeGreaterThan(0);
    expect(await json<EmptyFolderResult>(web(`${mb()}/folders/junk/empty`, { method: "POST" }))).toEqual({ deleted: junk.total });
    expect((await json<Folder>(web(`${mb()}/folders/junk`))).total).toBe(0);
  });
});
