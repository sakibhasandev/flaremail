// Mailboxes' pictures: who sets them, what they may be, and which messages show them.
// Storage is shared by the tests in this file.

import { beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type { CreateApiKeyResponse, Mailbox, Me, MessageDetail, MessageSummary, Page, User } from "@flaremail/api";
import { MAX_PICTURE_BYTES } from "@flaremail/api";
import { mailboxPictures } from "@flaremail/core/directory/directory";
import { provesSender } from "@flaremail/core/mail/auth-results";
import { pictureType } from "@flaremail/core/pictures";
import { handleEventsBatch } from "@flaremail/core/queues/events";
import { sweep } from "@flaremail/core/queues/sweep";
import type { Bindings } from "../src/cloudflare/bindings";
import { aliceMailbox, api, deliver, fetchApp, json, jsonBody, mime, platform, textMessage, WEB } from "./helpers";

const appEnv = env as unknown as Bindings;
const BOB = "bob@outside.test";
const STRANGER = "stranger@outside.test";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 4, 5, 6]);
const WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 9, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 7]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');

/** A request to the web hostname, signed in as `as` (dev bypass), or as the owner. */
function web(path: string, init: { method?: string; body?: unknown; image?: Uint8Array; as?: string } = {}) {
  const headers: Record<string, string> = { Origin: WEB };
  const body = init.image ?? jsonBody(headers, init.body);
  return fetchApp(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }), {
    ...appEnv,
    ...(init.as ? { DEV_AUTH_EMAIL: init.as } : {}),
  });
}

const setPicture = (mailbox: Mailbox, image: Uint8Array, as?: string) =>
  web(`/v1/mailboxes/${mailbox.id}/picture`, { method: "PUT", image, as });
const files = async (prefix: string) => (await appEnv.MESSAGES.list({ prefix })).objects.map((o) => o.key);

let alice: Mailbox;
let bobs: Mailbox;

beforeAll(async () => {
  // Bob opens his own mailbox and not alice's, which the owner opens.
  ({ mailbox: alice } = await aliceMailbox());
  bobs = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Bob", address: "bob@example.com" } }));
  await json<User>(web("/v1/users", { method: "POST", body: { email: BOB, role: "member", mailbox_ids: [bobs.id] } }));
});

describe("a mailbox's picture", () => {
  it("is none until one is set, then served as the image it is", async () => {
    expect(alice.picture).toBeNull();
    for (const [image, type] of [[PNG, "image/png"], [WEBP, "image/webp"], [JPEG, "image/jpeg"]] as const) {
      alice = await json<Mailbox>(setPicture(alice, image));
      expect(alice.picture).toMatch(/^pic_/);
      const res = await web(`/v1/pictures/${alice.picture}`);
      expect(res.status).toBe(200);
      expect(res.headers.get("Content-Type")).toBe(type);
      expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
      expect(res.headers.get("Cache-Control")).toContain("private");
      expect(new Uint8Array(await res.arrayBuffer())).toEqual(image);
    }
    expect((await json<Me>(web("/v1/me"))).mailboxes.find((m) => m.id === alice.id)!.picture).toBe(alice.picture);
  });

  it("replaces the one before it, which is gone", async () => {
    const before = alice.picture!;
    alice = await json<Mailbox>(setPicture(alice, PNG));
    expect(alice.picture).not.toBe(before);
    expect((await web(`/v1/pictures/${before}`)).status).toBe(404);
    expect(await files(`pictures/${alice.id}/`)).toEqual([`pictures/${alice.id}/${alice.picture}`]);
  });

  it("refuses what is not a PNG, JPEG or WebP image, and one that is too large", async () => {
    expect((await setPicture(alice, SVG)).status).toBe(400);
    expect((await setPicture(alice, new Uint8Array(0))).status).toBe(400);
    const large = new Uint8Array(MAX_PICTURE_BYTES + 1);
    large.set(PNG);
    expect((await setPicture(alice, large)).status).toBe(413);
    expect((await json<Page<Mailbox>>(web("/v1/mailboxes"))).items.find((m) => m.id === alice.id)!.picture).toBe(alice.picture);
    expect(pictureType(new TextEncoder().encode("RIFF1234WAVE"))).toBeNull();
  });

  it("is set by the people who open the mailbox and by its admins, and by no one else", async () => {
    expect((await setPicture(bobs, PNG, BOB)).status).toBe(200);
    // The owner administers bob's mailbox without opening it.
    bobs = await json<Mailbox>(setPicture(bobs, JPEG));
    expect((await setPicture(alice, PNG, BOB)).status).toBe(404);
    expect((await web(`/v1/mailboxes/${alice.id}/picture`, { method: "DELETE", as: BOB })).status).toBe(404);
    expect((await web("/v1/mailboxes/mbx_nope/picture", { method: "PUT", image: PNG })).status).toBe(404);

    const key = async (permissions: string[]) =>
      (await json<CreateApiKeyResponse>(
        web("/v1/api-keys", { method: "POST", body: { label: "k", scope_type: "mailbox", scope_id: alice.id, permissions } }),
      )).key;
    const put = async (permissions: string[]) => api(await key(permissions), `/v1/mailboxes/${alice.id}/picture`, { method: "PUT", raw: PNG });
    expect((await put(["read"])).status).toBe(403);
    alice = await json<Mailbox>(put(["manage"]));
  });

  it("shows to anyone on the deployment who has its ID, and to no one from outside", async () => {
    expect((await web(`/v1/pictures/${alice.picture}`, { as: BOB })).status).toBe(200);
    expect((await web(`/v1/pictures/${alice.picture}`, { as: STRANGER })).status).toBe(403);
    expect((await api(null, `/v1/pictures/${alice.picture}`)).status).toBe(401);
    expect((await web("/v1/pictures/pic_nope")).status).toBe(404);
  });
});

describe("pictures on messages", () => {
  const PASS = "Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=x@cf-bounce.example.com; dkim=pass header.d=example.com; dmarc=pass";
  const FAIL = "Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail";

  /** Delivers a message to `to` and returns it as a conversation's messages list it, and opened. */
  async function received(from: string, headers: string[], to = "alice@example.com", mailbox = alice) {
    const subject = `picture ${crypto.randomUUID()}`;
    expect(await deliver(textMessage({ from, to, subject, headers }), "sender@example.com", to)).toBeNull();
    const base = `/v1/mailboxes/${mailbox.id}/messages`;
    const as = mailbox === bobs ? BOB : undefined;
    const pages = await Promise.all(["inbox", "junk"].map((f) => json<Page<MessageSummary>>(web(`${base}?folder=${f}`, { as }))));
    const listed = pages.flatMap((p) => p.items).find((m) => m.subject === subject)!;
    const [inThread] = (await json<Page<MessageSummary>>(web(`${base}?thread=${listed.thread_id}`, { as }))).items;
    const opened = await json<MessageDetail>(web(`${base}/${listed.id}`, { as }));
    expect(inThread!.from_picture).toBe(opened.from_picture);
    return opened;
  }

  it("shows a sender's picture in another mailbox, when the checks prove the sender", async () => {
    expect((await received("Bob <bob@example.com>", [PASS])).from_picture).toBe(bobs.picture);
    expect((await received("Bob <BOB@Example.com>", [PASS])).from_picture).toBe(bobs.picture);
    expect((await received("Alice <alice@example.com>", [PASS], "bob@example.com", bobs)).from_picture).toBe(alice.picture);
  });

  it("shows none on mail that only claims to be from the mailbox", async () => {
    expect((await received("Bob <bob@example.com>", [FAIL])).from_picture).toBeUndefined();
    expect((await received("Bob <bob@example.com>", [])).from_picture).toBeUndefined();
    // Results that the sender wrote itself.
    const own = PASS.replace("mx.cloudflare.net", "mx.evil.test");
    expect((await received("Bob <bob@example.com>", [own])).from_picture).toBeUndefined();
    // Its own address, forged.
    expect((await received("Alice <alice@example.com>", [])).from_picture).toBeUndefined();
    // The name is not what counts.
    expect((await received("bob@example.com <eve@sender.test>", [PASS])).from_picture).toBeUndefined();
  });

  it("shows the mailbox's own picture on its Sent mail, and no one else's", async () => {
    const append = async (from: string) => {
      const raw = mime([`From: ${from}`, "To: x@sender.test", "Subject: sent", `Message-ID: <${crypto.randomUUID()}@example.com>`, "", "hi", ""]);
      const { id } = await json<{ id: string }>(web(`/v1/mailboxes/${alice.id}/messages?folder=sent`, { method: "POST", image: raw }));
      return json<MessageDetail>(web(`/v1/mailboxes/${alice.id}/messages/${id}`));
    };
    expect((await append("alice@example.com")).from_picture).toBe(alice.picture);
    expect((await append("bob@example.com")).from_picture).toBeUndefined();
  });

  it("shows none for an address that several mailboxes share", async () => {
    await json(web("/v1/addresses", { method: "POST", body: { address: "team@example.com", mailbox_ids: [alice.id, bobs.id] } }));
    expect((await received("Team <team@example.com>", [PASS])).from_picture).toBeUndefined();
  });

  it("looks up more senders than one query can name", async () => {
    const senders = Array.from({ length: 200 }, (_, i) => `someone${i}@example.com`);
    const found = await mailboxPictures(platform.db, [...senders, "alice@example.com", "bob@example.com", "alice@sender.test"]);
    expect([...found.keys()].sort()).toEqual(["alice@example.com", "bob@example.com"]);
  });

  it("takes the domain's own signature as proof where there is no DMARC policy", () => {
    expect(provesSender({ dmarc: "none", signed_by: "example.com" }, "bob@Example.com")).toBe(true);
    expect(provesSender({ dmarc: "none", signed_by: "sender.test" }, "bob@example.com")).toBe(false);
    expect(provesSender({ dmarc: "none", signed_by: null }, "bob@example.com")).toBe(false);
    expect(provesSender({ dmarc: "fail", signed_by: "example.com" }, "bob@example.com")).toBe(false);
    expect(provesSender(null, "bob@example.com")).toBe(false);
  });
});

describe("clearing pictures away", () => {
  it("keeps a picture through the daily sweep", async () => {
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 48 * 60 * 60 * 1000);
    await sweep(platform);
    vi.restoreAllMocks();
    expect((await web(`/v1/pictures/${alice.picture}`)).status).toBe(200);
  });

  it("removes one, and its file", async () => {
    expect((await web(`/v1/mailboxes/${alice.id}/picture`, { method: "DELETE" })).status).toBe(204);
    expect((await web(`/v1/pictures/${alice.picture}`)).status).toBe(404);
    expect(await files(`pictures/${alice.id}/`)).toEqual([]);
    expect((await json<Me>(web("/v1/me"))).mailboxes.find((m) => m.id === alice.id)!.picture).toBeNull();
    // Removing none is no error.
    expect((await web(`/v1/mailboxes/${alice.id}/picture`, { method: "DELETE" })).status).toBe(204);
  });

  it("deletes a deleted mailbox's picture with its mail", async () => {
    expect(await files(`pictures/${bobs.id}/`)).toHaveLength(1);
    expect((await web(`/v1/mailboxes/${bobs.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await web(`/v1/pictures/${bobs.picture}`)).status).toBe(404);
    const ack = vi.fn();
    await handleEventsBatch({ messages: [{ body: { kind: "purge_mailbox", mailbox_id: bobs.id }, attempts: 1, ack, retry: vi.fn() }] }, platform);
    expect(ack).toHaveBeenCalled();
    expect(await files(`pictures/${bobs.id}/`)).toEqual([]);
  });
});
