// Checks that HTTP routes make of their requests, and who may use them: the setup summary,
// deployment defaults, webhooks (who sees and deletes which), attachments, IMAP imports, and
// changes to mailboxes and people. Storage is shared by the tests in this file.

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import type {
  CreateApiKeyResponse,
  CreateAppPasswordResponse,
  CreateWebhookResponse,
  DeploymentDefaults,
  Domain,
  Mailbox,
  Me,
  MessageSummary,
  Page,
  SessionResponse,
  SetupStatus,
  User,
  Webhook,
} from "@flaremail/api";
import { WEBHOOK_EVENT_TYPES } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { invalidateConfig } from "@flaremail/core/config";
import { deleteUser, setUserRole } from "@flaremail/core/directory/directory";
import { imports } from "@flaremail/core/directory/schema";
import { aliceMailbox, api, deliver, fetchApp, json, jsonBody, mime, WEB, platform } from "./helpers";

const appEnv = env as unknown as Bindings;
const EVENTS_MESSAGE = `events must be a non-empty list of: ${WEBHOOK_EVENT_TYPES.join(", ")}.`;
const BOB = "bob@outside.test";

/** A request to the web hostname, signed in as `as` (dev bypass), or as the owner. */
function web(path: string, init: { method?: string; body?: unknown; as?: string; bindings?: Partial<Bindings> } = {}) {
  const headers: Record<string, string> = { Origin: WEB };
  const body = jsonBody(headers, init.body);
  const bindings = { ...appEnv, ...(init.as ? { DEV_AUTH_EMAIL: init.as } : {}), ...init.bindings };
  return fetchApp(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }), bindings);
}

/** The status and error message of a refused request. */
async function refusal(res: Response | Promise<Response>): Promise<[number, string]> {
  const r = await res;
  return [r.status, ((await r.json()) as { error: { message: string } }).error.message];
}

let me: Me;
let alice: Mailbox;
let team: Mailbox;
let example: Domain;
let bob: User;

beforeAll(async () => {
  // Bob opens alice's mailbox; nobody but the owner's keys opens team's.
  ({ me, mailbox: alice } = await aliceMailbox());
  example = (await json<Page<Domain>>(web("/v1/domains"))).items[0]!;
  team = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Team", address: "team@example.com" } }));
  bob = await json<User>(web("/v1/users", { method: "POST", body: { email: BOB, role: "member", mailbox_ids: [alice.id] } }));
});

afterEach(() => {
  vi.restoreAllMocks();
});

async function apiKey(body: Record<string, unknown>, as?: string): Promise<string> {
  return (await json<CreateApiKeyResponse>(web("/v1/api-keys", { method: "POST", as, body: { label: "k", ...body } }))).key;
}

// ---------------------------------------------------------------- setup

describe("the setup summary", () => {
  it("tells the owner how the deployment is set up", async () => {
    const status = await json<SetupStatus>(web("/v1/setup"));
    expect(status).toMatchObject({
      web_hostname: "localhost",
      access: { team_domain: null, audience_set: false, managed_policy: false },
      owner_email: "owner@example.com",
      cloudflare_api: { token_set: false, account_id: null },
      raw_send_mode: "binding",
      domain_count: 1,
      mailbox_count: 2,
      user_count: 2,
    });
  });

  it("sends raw mail through the REST API once the account is known", async () => {
    invalidateConfig();
    try {
      // A token whose account cannot be found leaves raw mail to the binding.
      vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ success: false, errors: [{ message: "down" }] }, { status: 500 }));
      const unknown = await json<SetupStatus>(web("/v1/setup", { bindings: { FLAREMAIL_CF_API_TOKEN: "token" } }));
      expect(unknown.cloudflare_api).toEqual({ token_set: true, account_id: null });
      expect(unknown.raw_send_mode).toBe("binding");
      invalidateConfig();
      const known = await json<SetupStatus>(web("/v1/setup", { bindings: { FLAREMAIL_CF_API_TOKEN: "token", CF_ACCOUNT_ID: "acc_1" } }));
      expect(known.cloudflare_api).toEqual({ token_set: true, account_id: "acc_1" });
      expect(known.raw_send_mode).toBe("rest");
    } finally {
      invalidateConfig();
    }
  });

  it("is for the owner only", async () => {
    expect(await refusal(web("/v1/setup", { as: BOB }))).toEqual([403, "Only the owner can do this."]);
    const key = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["read", "send", "manage"] });
    expect((await api(key, "/v1/setup")).status).toBe(403);
  });
});

// ---------------------------------------------------------------- deployment defaults

describe("deployment defaults", () => {
  const put = (body: unknown, as?: string) => web("/v1/defaults", { method: "PUT", body, as });

  it("refuses each value that is not allowed, with what is", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ theme: "blue" }, "theme must be one of: light, dark."],
      [{ background: "Not An ID" }, "background must be a background's ID or null."],
      [{ background: 7 }, "background must be a background's ID or null."],
      [{ background: "x".repeat(41) }, "background must be a background's ID or null."],
      [{ density: "roomy" }, "density must be one of: default, comfortable, compact."],
      [{ reading_pane: "left" }, "reading_pane must be one of: none, vertical, horizontal."],
      [{ inbox_type: "important" }, "inbox_type must be one of: default, unread, starred."],
      [{ inbox_tabs: "social" }, "inbox_tabs must be a list of categories."],
      [{ inbox_tabs: ["social", "primary"] }, "inbox_tabs must be one of: promotions, social, updates, forums."],
      [{ show_images: "yes" }, "show_images must be true or false."],
      [{ show_images: null }, "show_images must be true or false."],
      [{ mailbox_quota_bytes: 0 }, "mailbox_quota_bytes must be a positive whole number of bytes, or null."],
      [{ mailbox_quota_bytes: 1.5 }, "mailbox_quota_bytes must be a positive whole number of bytes, or null."],
      [{ mailbox_quota_bytes: "100" }, "mailbox_quota_bytes must be a positive whole number of bytes, or null."],
      [{ mailbox_daily_send_limit: 0 }, "mailbox_daily_send_limit must be a whole number from 1 to 100000."],
      [{ mailbox_daily_send_limit: 100_001 }, "mailbox_daily_send_limit must be a whole number from 1 to 100000."],
      [{ mailbox_daily_send_limit: null }, "mailbox_daily_send_limit must be a whole number from 1 to 100000."],
      [{ mailbox_daily_send_limit: 2.5 }, "mailbox_daily_send_limit must be a whole number from 1 to 100000."],
      [{ mailbox_ai: true }, 'mailbox_ai must be an object such as {"spam_filter": true}.'],
      // The first field that is wrong is the one reported.
      [{ theme: "blue", density: "roomy" }, "theme must be one of: light, dark."],
      [{ show_images: 1, mailbox_quota_bytes: 0 }, "show_images must be true or false."],
    ];
    const before = await json<DeploymentDefaults>(web("/v1/defaults"));
    for (const [body, message] of cases) expect(await refusal(put(body)), JSON.stringify(body)).toEqual([400, message]);
    // A request with one wrong value changes nothing.
    expect((await put({ theme: before.theme === "dark" ? "light" : "dark", density: "roomy" })).status).toBe(400);
    expect(await json<DeploymentDefaults>(web("/v1/defaults"))).toEqual(before);
  });

  it("changes the values given and keeps the rest", async () => {
    const before = await json<DeploymentDefaults>(web("/v1/defaults"));
    const changed = await json<DeploymentDefaults>(
      put({
        theme: "light",
        background: "aurora-2",
        density: "compact",
        reading_pane: "vertical",
        inbox_type: "unread",
        inbox_tabs: ["forums", "social", "forums"],
        show_images: false,
        mailbox_quota_bytes: 1_000_000,
        mailbox_daily_send_limit: 100_000,
        mailbox_ai: { spam_filter: true },
      }),
    );
    expect(changed).toEqual({
      ...before,
      theme: "light",
      background: "aurora-2",
      density: "compact",
      reading_pane: "vertical",
      inbox_type: "unread",
      inbox_tabs: ["forums", "social"],
      show_images: false,
      mailbox_quota_bytes: 1_000_000,
      mailbox_daily_send_limit: 100_000,
      mailbox_ai: { ...before.mailbox_ai, spam_filter: true },
    });
    expect(await json<DeploymentDefaults>(web("/v1/defaults"))).toEqual(changed);
    const cleared = await json<DeploymentDefaults>(put({ background: null, mailbox_quota_bytes: null, inbox_tabs: [], mailbox_ai: {} }));
    expect(cleared).toEqual({ ...changed, background: null, mailbox_quota_bytes: null, inbox_tabs: [] });
    await json(put({ ...before }));
    expect(await json<DeploymentDefaults>(web("/v1/defaults"))).toEqual(before);
  });

  it("are changed by the owner only", async () => {
    expect(await refusal(put({ theme: "light" }, BOB))).toEqual([403, "Only the owner can do this."]);
  });
});

// ---------------------------------------------------------------- webhooks

describe("webhooks", () => {
  const create = (body: Record<string, unknown>, as?: string) =>
    web("/v1/webhooks", { method: "POST", as, body: { events: ["message.received"], scope_type: "mailbox", scope_id: alice.id, ...body } });

  it("check the URL and the events", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ url: undefined }, "url is required."],
      [{ url: "  " }, "url is required."],
      [{ url: `https://hooks.test/${"x".repeat(2000)}` }, "url is too long."],
      [{ url: "not a url" }, "url is not a valid URL."],
      [{ url: "http://hooks.test/x" }, "Webhook URLs must use https."],
      [{ url: "ftp://localhost/x" }, "Webhook URLs must use https."],
      [{ url: "https://hooks.test/x", events: [] }, EVENTS_MESSAGE],
      [{ url: "https://hooks.test/x", events: "message.received" }, EVENTS_MESSAGE],
      [{ url: "https://hooks.test/x", events: ["message.received", "message.read"] }, EVENTS_MESSAGE],
      // The URL is checked before the events.
      [{ url: "http://hooks.test/x", events: [] }, "Webhook URLs must use https."],
    ];
    for (const [body, message] of cases) expect(await refusal(create(body)), JSON.stringify(body)).toEqual([400, message]);
    // Plain http only to this machine, for trying webhooks out. Each event once.
    for (const url of ["http://localhost:8080/hook", "http://127.0.0.1/hook"]) {
      const made = await json<CreateWebhookResponse>(create({ url, events: ["message.received", "message.received", "message.bounced"] }));
      expect(made.webhook.url).toBe(url);
      expect(made.webhook.events).toEqual(["message.received", "message.bounced"]);
      expect(made.signing_secret).toMatch(/^whsec_/);
      expect((await web(`/v1/webhooks/${made.webhook.id}`, { method: "DELETE" })).status).toBe(204);
    }
  });

  it("keep a domain named by its name as its ID", async () => {
    const made = await json<CreateWebhookResponse>(create({ url: "https://hooks.test/d", scope_type: "domain", scope_id: "example.com" }));
    expect(made.webhook.scope_id).toBe(example.id);
    // A domain-wide key names its domain either way and stays within it.
    const key = await apiKey({ scope_type: "domain", scope_id: "example.com", permissions: ["manage", "read"] });
    const body = { url: "https://hooks.test/k", events: ["message.bounced"], scope_type: "domain", scope_id: "example.com" };
    expect((await api(key, "/v1/webhooks", { method: "POST", body })).status).toBe(201);
    expect((await api(key, "/v1/webhooks", { method: "POST", body: { ...body, scope_id: example.id } })).status).toBe(201);
    expect(await refusal(api(key, "/v1/webhooks", { method: "POST", body: { ...body, scope_type: "mailbox", scope_id: alice.id } }))).toEqual([
      403,
      "API keys can register webhooks only within their own scope.",
    ]);
    expect((await web(`/v1/webhooks/${made.webhook.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("are registered by API keys within their own scope only", async () => {
    const key = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["manage", "read"] });
    const body = { url: "https://hooks.test/m", events: ["message.received"], scope_type: "mailbox", scope_id: team.id };
    expect(await refusal(api(key, "/v1/webhooks", { method: "POST", body }))).toEqual([403, "API keys can register webhooks only within their own scope."]);
    expect(await refusal(api(key, "/v1/webhooks", { method: "POST", body: { ...body, scope_type: "deployment", scope_id: null } }))).toEqual([
      403,
      "API keys can register webhooks only within their own scope.",
    ]);
    // Message events need read too, checked before the scope.
    const manageOnly = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["manage"] });
    expect((await refusal(api(manageOnly, "/v1/webhooks", { method: "POST", body })))[0]).toBe(403);
    expect(await refusal(api(manageOnly, "/v1/webhooks", { method: "POST", body: { ...body, scope_id: 7 } }))).toEqual([
      403,
      "Message events carry senders, recipients and subjects: this API key needs the read permission too.",
    ]);
    // A key without manage registers none, and lists none.
    const readOnly = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["read"] });
    const own = { ...body, scope_id: alice.id };
    expect(await refusal(api(readOnly, "/v1/webhooks", { method: "POST", body: own }))).toEqual([403, "This API key lacks the manage permission."]);
    expect(await refusal(api(readOnly, "/v1/webhooks"))).toEqual([403, "This API key lacks the manage permission."]);
    // Within its own scope, a key with both may.
    expect((await api(key, "/v1/webhooks", { method: "POST", body: own })).status).toBe(201);
  });

  it("are seen and deleted by whoever registered them, keys within their scope, and the owner", async () => {
    const mine = await json<CreateWebhookResponse>(create({ url: "https://hooks.test/owner", scope_id: team.id }));
    const bobs = await json<CreateWebhookResponse>(create({ url: "https://hooks.test/bob" }, BOB));
    const ids = async (res: Promise<Response>) => (await json<Page<Webhook>>(res)).items.map((w) => w.id);

    const all = await ids(web("/v1/webhooks"));
    expect(all).toEqual(expect.arrayContaining([mine.webhook.id, bobs.webhook.id]));
    expect(await ids(web("/v1/webhooks", { as: BOB }))).toEqual([bobs.webhook.id]);
    // A key sees the webhooks of its own scope, whoever registered them.
    const aliceKey = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["manage"] });
    const seen = await ids(api(aliceKey, "/v1/webhooks"));
    expect(seen).toContain(bobs.webhook.id);
    expect(seen).not.toContain(mine.webhook.id);
    // An owner's deployment-wide key sees them all.
    const deploymentKey = await apiKey({ scope_type: "deployment", permissions: ["manage"] });
    expect(await ids(api(deploymentKey, "/v1/webhooks"))).toEqual(all);

    // Others get a 404, as for a webhook that does not exist.
    expect(await refusal(web(`/v1/webhooks/${mine.webhook.id}`, { method: "DELETE", as: BOB }))).toEqual([404, "Webhook not found."]);
    expect(await refusal(api(aliceKey, `/v1/webhooks/${mine.webhook.id}`, { method: "DELETE" }))).toEqual([404, "Webhook not found."]);
    expect(await refusal(web("/v1/webhooks/whk_nope", { method: "DELETE" }))).toEqual([404, "Webhook not found."]);
    expect((await api(aliceKey, `/v1/webhooks/${bobs.webhook.id}`, { method: "DELETE" })).status).toBe(204);
    expect((await web(`/v1/webhooks/${mine.webhook.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("are not for proxy tokens, or people who are not users", async () => {
    const app = await json<CreateAppPasswordResponse>(web("/v1/app-passwords", { method: "POST", body: { mailbox_id: alice.id, label: "phone" } }));
    const session = await json<SessionResponse>(api(null, "/v1/sessions", { method: "POST", body: { address: "alice@example.com", password: app.password } }));
    expect((await api(session.token, "/v1/webhooks")).status).toBe(403);
    expect((await api(session.token, "/v1/webhooks", { method: "POST", body: { url: "https://hooks.test/p" } })).status).toBe(403);
    expect(await refusal(web("/v1/webhooks", { as: "stranger@outside.test" }))).toEqual([
      403,
      "stranger@outside.test is not a flaremail user. Ask the owner to add you.",
    ]);
  });
});

// ---------------------------------------------------------------- attachments

describe("attachments", () => {
  const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  let id: string;
  const path = (n: string | number, query = "") => `/v1/mailboxes/${alice.id}/messages/${id}/attachments/${n}${query}`;

  beforeAll(async () => {
    const raw = mime([
      "From: Eve <eve@sender.test>",
      "To: alice@example.com",
      "Subject: with attachments",
      "Message-ID: <attachments@sender.test>",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/plain",
      "",
      "Two files.",
      "--b",
      'Content-Type: image/png; name="pixel one.png"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="pixel one.png"',
      "",
      PNG,
      "--b",
      "Content-Type: text/csv",
      "Content-Disposition: attachment",
      "",
      "a,b",
      "--b--",
      "",
    ]);
    expect(await deliver(raw, "eve@sender.test", "alice@example.com")).toBeNull();
    const inbox = await json<Page<MessageSummary>>(web(`/v1/mailboxes/${alice.id}/messages?folder=inbox`));
    id = inbox.items.find((m) => m.subject === "with attachments")!.id;
  });

  it("are downloaded, never shown as a page", async () => {
    const res = await web(path(0));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
    expect(res.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''pixel%20one.png");
    expect(res.headers.get("Content-Security-Policy")).toBe("sandbox; default-src 'none'");
    expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(res.headers.get("X-Flaremail-Content-Type")).toBe("image/png");
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(Uint8Array.from(atob(PNG), (ch) => ch.charCodeAt(0)));
  });

  it("are shown inline when asked, if they are images that are safe to show", async () => {
    const image = await web(path(0, "?inline=1"));
    expect(image.headers.get("Content-Type")).toBe("image/png");
    expect(image.headers.get("Content-Disposition")).toBe("inline; filename*=UTF-8''pixel%20one.png");
    await image.body?.cancel();
    const csv = await web(path(1, "?inline=1"));
    expect(csv.headers.get("Content-Type")).toBe("application/octet-stream");
    // An attachment without a name is named by its place.
    expect(csv.headers.get("Content-Disposition")).toBe("attachment; filename*=UTF-8''attachment-1");
    expect(csv.headers.get("X-Flaremail-Content-Type")).toBe("text/csv");
    expect(await csv.text()).toBe("a,b");
    const notAsked = await web(path(0, "?inline=yes"));
    expect(notAsked.headers.get("Content-Type")).toBe("application/octet-stream");
    await notAsked.body?.cancel();
  });

  it("are downloaded whatever the sender wrote as their type", async () => {
    const raw = mime([
      "From: Eve <eve@sender.test>",
      "To: alice@example.com",
      "Subject: odd types",
      "Message-ID: <odd-types@sender.test>",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      ...["application/文档", "application/a\0b"].flatMap((type) => ["--b", `Content-Type: ${type}`, "Content-Disposition: attachment", "", "data"]),
      "--b--",
      "",
    ]);
    expect(await deliver(raw, "eve@sender.test", "alice@example.com")).toBeNull();
    const inbox = await json<Page<MessageSummary>>(web(`/v1/mailboxes/${alice.id}/messages?folder=inbox`));
    const odd = inbox.items.find((m) => m.subject === "odd types")!.id;
    for (const n of [0, 1]) {
      const res = await web(`/v1/mailboxes/${alice.id}/messages/${odd}/attachments/${n}`);
      expect([n, res.status, res.headers.get("X-Flaremail-Content-Type")]).toEqual([n, 200, "application/octet-stream"]);
      expect(await res.text()).toBe("data");
    }
  });

  it("refuse a number that is not an attachment's, and a message that is not there", async () => {
    expect(await refusal(web(path(2)))).toEqual([404, "Attachment not found."]);
    expect(await refusal(web(path("x")))).toEqual([400, "n must be a non-negative integer."]);
    expect(await refusal(web(path(-1)))).toEqual([400, "n must be a non-negative integer."]);
    expect(await refusal(web(`/v1/mailboxes/${alice.id}/messages/msg_nope/attachments/0`))).toEqual([404, "Message not found."]);
  });

  it("need a credential that can read the mailbox", async () => {
    const sendOnly = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["send"] });
    expect(await refusal(api(sendOnly, path(0)))).toEqual([403, "This API key lacks the read permission."]);
    const elsewhere = await apiKey({ scope_type: "mailbox", scope_id: team.id, permissions: ["read"] });
    expect(await refusal(api(elsewhere, path(0)))).toEqual([404, "Mailbox not found."]);
    const reader = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["read"] });
    const res = await api(reader, path(0));
    expect(res.status).toBe(200);
    await res.body?.cancel();
  });

  it("are not found when the message's content is gone", async () => {
    const keys = (await appEnv.MESSAGES.list({ prefix: `mailboxes/${alice.id}/` })).objects.map((o) => o.key);
    for (const key of keys) {
      const obj = await appEnv.MESSAGES.get(key);
      if ((await obj!.text()).includes("<attachments@sender.test>")) await appEnv.MESSAGES.delete(key);
    }
    expect(await refusal(web(path(0)))).toEqual([404, "Message content not found."]);
  });
});

// ---------------------------------------------------------------- imports

describe("IMAP imports", () => {
  const start = (body: Record<string, unknown>, mailboxId = alice.id) =>
    web(`/v1/mailboxes/${mailboxId}/imports`, { method: "POST", body: { username: "me@x.test", password: "secret", ...body } });

  it("check the request, field by field", async () => {
    const cases: [Record<string, unknown>, string][] = [
      [{ provider: "outlook" }, "provider must be one of gmail, yahoo, icloud, aol, fastmail, other."],
      [{ provider: "other" }, "host is required for another IMAP server."],
      [{ provider: "other", host: "  " }, "host is required for another IMAP server."],
      [{ provider: "other", host: "not a host" }, "host must be a hostname such as imap.example.com."],
      [{ provider: "other", host: "999.1.1.1" }, "host must be a hostname such as imap.example.com."],
      [{ provider: "other", host: "10.0.0.1", port: 993 }, "host must be a mail server on the internet, not a private or local address."],
      [{ provider: "other", host: "203.0.113.5", port: 25 }, "port must be an IMAP port, such as 993."],
      [{ provider: "other", host: "imap.x.test", port: 0 }, "port must be an IMAP port, such as 993."],
      [{ provider: "other", host: "imap.x.test", port: 65_536 }, "port must be an IMAP port, such as 993."],
      [{ provider: "other", host: "imap.x.test", port: 993.5 }, "port must be an IMAP port, such as 993."],
      [{ provider: "other", host: "imap.x.test", port: "993" }, "port must be an IMAP port, such as 993."],
      [{ provider: "gmail", security: "ssl" }, "security must be tls or starttls."],
      [{ provider: "gmail", username: "" }, "username is required."],
      [{ provider: "gmail", password: "" }, "password is required."],
      [{ provider: "gmail", password: 12345 }, "password is required."],
      [{ provider: "gmail", password: "x".repeat(1001) }, "password is too long."],
      [{ provider: "gmail", include_trash_and_junk: "yes" }, "include_trash_and_junk must be true or false."],
      // In that order: the server, then the account, then the rest.
      [{ provider: "other", port: 25, password: "" }, "host is required for another IMAP server."],
      [{ provider: "gmail", security: "ssl", password: "" }, "security must be tls or starttls."],
      [{ provider: "gmail", password: "", include_trash_and_junk: "yes" }, "password is required."],
    ];
    for (const [body, message] of cases) {
      const [status, text] = await refusal(start(body));
      expect(status, JSON.stringify(body)).toBe(400);
      if (body.provider === "outlook") expect(text.startsWith("provider must be one of gmail,")).toBe(true);
      else expect(text, JSON.stringify(body)).toBe(message);
    }
  });

  it("run one at a time per account, and at most three at once in a mailbox", async () => {
    const now = Date.now();
    const running = (n: number, account: string, host: string) => ({
      id: `imp_test${n}`,
      mailbox_id: team.id,
      account,
      host,
      status: "running" as const,
      job: {} as never,
      created_at: now,
      updated_at: now,
    });
    await platform.db.insert(imports).values([running(1, "me@x.test", "imap.gmail.com"), running(2, "two@x.test", "imap.x.test")]);
    try {
      // Owner is not a user of team: an owner's deployment-wide key opens it.
      const key = await apiKey({ scope_type: "deployment", permissions: ["read", "manage"] });
      const startAs = (body: Record<string, unknown>) =>
        api(key, `/v1/mailboxes/${team.id}/imports`, { method: "POST", body: { password: "secret", ...body } });
      expect(await refusal(startAs({ provider: "gmail", username: "Me@X.test" }))).toEqual([409, "Me@X.test is already being imported into this mailbox."]);
      await platform.db.insert(imports).values(running(3, "three@x.test", "imap.x.test"));
      expect(await refusal(startAs({ provider: "gmail", username: "four@x.test" }))).toEqual([409, "At most 3 imports can run at once in one mailbox."]);
    } finally {
      await platform.db.delete(imports);
    }
  });
});

// ---------------------------------------------------------------- mailboxes and people

describe("changes to mailboxes and people", () => {
  it("check a mailbox's status and users", async () => {
    const patch = (body: unknown) => web(`/v1/mailboxes/${team.id}`, { method: "PATCH", body });
    expect(await refusal(patch({ status: "paused" }))).toEqual([400, "status must be active or disabled."]);
    expect(await refusal(patch({ user_ids: ["usr_nope"] }))).toEqual([400, "User usr_nope does not exist."]);
    expect(await refusal(patch({ user_ids: "usr_nope" }))).toEqual([400, "user_ids must be an array of strings."]);
    const changed = await json<Mailbox>(patch({ status: "disabled", display_name: " Team B " }));
    expect(changed).toMatchObject({ status: "disabled", display_name: "Team B" });
    expect((await json<Mailbox>(patch({ status: "active" }))).status).toBe("active");
    // Users are set as given, and the owner, made a user, then opens it.
    await json(patch({ user_ids: [me.user!.id, bob.id] }));
    expect((await json<{ user_ids: string[] }>(web(`/v1/mailboxes/${team.id}`))).user_ids.sort()).toEqual([me.user!.id, bob.id].sort());
    await json(patch({ user_ids: [] }));
    expect((await json<{ user_ids: string[] }>(web(`/v1/mailboxes/${team.id}`))).user_ids).toEqual([]);
    expect(await refusal(web("/v1/mailboxes", { method: "POST", body: { display_name: "X", address: "x@example.com", user_ids: ["usr_nope"] } }))).toEqual([
      400,
      "User usr_nope does not exist.",
    ]);
  });

  it("change nothing of a mailbox when its users are refused", async () => {
    const before = await json<Mailbox>(web(`/v1/mailboxes/${team.id}`));
    const res = web(`/v1/mailboxes/${team.id}`, { method: "PATCH", body: { display_name: "Renamed", status: "disabled", user_ids: ["usr_nope"] } });
    expect(await refusal(res)).toEqual([400, "User usr_nope does not exist."]);
    expect(await json<Mailbox>(web(`/v1/mailboxes/${team.id}`))).toMatchObject({ display_name: before.display_name, status: before.status });
  });

  it("take a domain administrator's domains by name or ID, and store IDs", async () => {
    const admins = async (userId: string) =>
      (await env.DB.prepare("SELECT domain_id FROM domain_admins WHERE user_id = ?").bind(userId).all<{ domain_id: string }>()).results.map((r) => r.domain_id);
    const made = await json<User>(
      web("/v1/users", { method: "POST", body: { email: "nadia@outside.test", role: "domain_admin", domain_ids: ["Example.com"] } }),
    );
    expect(made.domain_ids).toEqual([example.id]);
    expect(await admins(made.id)).toEqual([example.id]);
    const patch = (body: unknown) => web(`/v1/users/${made.id}`, { method: "PATCH", body });
    expect((await json<User>(patch({ domain_ids: [example.id] }))).domain_ids).toEqual([example.id]);
    expect((await json<User>(patch({ domain_ids: ["example.com"] }))).domain_ids).toEqual([example.id]);
    // A name that is no domain is refused, and no half-made person is left behind.
    const refused = web("/v1/users", { method: "POST", body: { email: "nobody@outside.test", role: "domain_admin", domain_ids: ["nope.test"] } });
    expect(await refusal(refused)).toEqual([400, "Domain nope.test does not exist."]);
    expect((await json<Page<User>>(web("/v1/users"))).items.some((u) => u.email === "nobody@outside.test")).toBe(false);

    // Someone who stops being a domain administrator loses their domains, so being made one
    // again by role alone does not bring them back.
    expect((await json<User>(patch({ role: "member" }))).domain_ids).toEqual([]);
    expect(await admins(made.id)).toEqual([]);
    expect((await json<User>(patch({ role: "domain_admin" }))).domain_ids).toEqual([]);
    // Domains given to someone who is not a domain administrator are not kept either.
    await json<User>(patch({ role: "member", domain_ids: [example.id] }));
    expect(await admins(made.id)).toEqual([]);
    expect((await web(`/v1/users/${made.id}`, { method: "DELETE" })).status).toBe(204);
  });

  it("let a key without read change mail, but not learn what it says or which messages there are", async () => {
    expect(await deliver(mime(["From: Eve <eve@sender.test>", "To: alice@example.com", "Subject: for readers only", "", "secret words"]), "eve@sender.test", "alice@example.com")).toBeNull();
    const list = await json<Page<MessageSummary>>(web(`/v1/mailboxes/${alice.id}/messages?folder=inbox`));
    const message = list.items.find((m) => m.subject === "for readers only")!;
    const writer = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["manage"] });
    const path = `/v1/mailboxes/${alice.id}/messages`;

    const changed = await api(writer, `${path}/${message.id}`, { method: "PATCH", body: { flags: { add: ["\\Flagged"] } } });
    expect(changed.status).toBe(200);
    const answer = (await changed.json()) as Record<string, unknown>;
    expect(Object.keys(answer).sort()).toEqual(["flags", "folder_id", "id", "modseq", "uid"]);
    expect(answer).toMatchObject({ id: message.id, flags: expect.arrayContaining(["\\Flagged"]) });

    // A range of UIDs would name every message in the folder.
    const byRange = api(writer, `${path}/batch`, { method: "POST", body: { action: "flags", folder_id: message.folder_id, uids: "1:*", flags: {} } });
    expect(await refusal(byRange)).toEqual([403, "Without the read permission, name the messages by ids, not by folder_id and uids."]);
    const byId = await api(writer, `${path}/batch`, { method: "POST", body: { action: "flags", ids: [message.id], flags: { remove: ["\\Flagged"] } } });
    expect(byId.status).toBe(200);

    // With read as well, both answer as before.
    const both = await apiKey({ scope_type: "mailbox", scope_id: alice.id, permissions: ["read", "manage"] });
    const full = await json<MessageSummary>(api(both, `${path}/${message.id}`, { method: "PATCH", body: {} }));
    expect(full).toMatchObject({ subject: "for readers only", from: { address: "eve@sender.test" } });
    const ranged = await api(both, `${path}/batch`, { method: "POST", body: { action: "flags", folder_id: message.folder_id, uids: "1:*", flags: {} } });
    expect(ranged.status).toBe(200);
  });

  it("keep a deployment's last owner, and check roles", async () => {
    const patch = (id: string, body: unknown, as?: string) => web(`/v1/users/${id}`, { method: "PATCH", body, as });
    expect(await refusal(patch(me.user!.id, { role: "boss" }))).toEqual([400, "role must be owner, domain_admin or member."]);
    expect(await refusal(patch(me.user!.id, { role: "member" }))).toEqual([409, "A deployment needs at least one owner."]);
    expect(await refusal(patch("usr_nope", { role: "member" }))).toEqual([404, "User not found."]);
    expect(await refusal(patch(bob.id, { mailbox_ids: ["mbx_nope"] }))).toEqual([400, "Mailbox mbx_nope does not exist."]);
    expect(await refusal(patch(bob.id, { role: "domain_admin", domain_ids: ["dom_nope"] }))).toEqual([400, "Domain dom_nope does not exist."]);
    // A refused change changes nothing, the role included.
    const people = (await json<{ items: User[] }>(web("/v1/users"))).items;
    expect(people.find((u) => u.id === bob.id)!.role).toBe("member");
    expect(await refusal(patch(bob.id, { role: "member" }, BOB))).toEqual([403, "Only the owner can do this."]);
    expect(await refusal(web(`/v1/users/${me.user!.id}`, { method: "DELETE" }))).toEqual([409, "You cannot remove yourself."]);
    // An owner's key is not a person, and cannot remove the last owner either.
    const key = await apiKey({ scope_type: "deployment", permissions: ["manage"] });
    expect(await refusal(api(key, `/v1/users/${me.user!.id}`, { method: "DELETE" }))).toEqual([409, "A deployment needs at least one owner."]);
    // With a second owner, one can stop being one, and be removed.
    const carol = await json<User>(web("/v1/users", { method: "POST", body: { email: "carol@outside.test", role: "owner" } }));
    expect((await json<User>(patch(carol.id, { role: "member" }))).role).toBe("member");
    expect((await json<User>(patch(carol.id, { role: "owner" }))).role).toBe("owner");
    expect((await web(`/v1/users/${carol.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await refusal(patch(me.user!.id, { role: "domain_admin" }))).toEqual([409, "A deployment needs at least one owner."]);
  });

  it("keep an owner when two owners are demoted or removed at the same moment", async () => {
    const [dora, erin] = await Promise.all(
      ["dora", "erin"].map((n) => json<User>(web("/v1/users", { method: "POST", body: { email: `${n}@outside.test`, role: "owner" } }))),
    );
    const owners = async () =>
      (await env.DB.prepare("SELECT id FROM users WHERE role = 'owner'").all<{ id: string }>()).results.map((r) => r.id);
    const setRole = (role: string, ...ids: string[]) =>
      env.DB.prepare(`UPDATE users SET role = ? WHERE id IN (${ids.map(() => "?").join(", ")})`).bind(role, ...ids).run();
    // For the length of the test, Dora and Erin are the only owners.
    await setRole("member", me.user!.id);
    try {
      // Each change is one statement that leaves an owner, so only one of the two happens.
      expect((await Promise.all([setUserRole(platform.db, dora!.id, "member"), setUserRole(platform.db, erin!.id, "domain_admin")])).sort()).toEqual([false, true]);
      expect(await owners()).toHaveLength(1);
      await setRole("owner", dora!.id, erin!.id);
      expect((await Promise.all([deleteUser(platform.db, dora!.id), deleteUser(platform.db, erin!.id)])).sort()).toEqual([false, true]);
      expect(await owners()).toHaveLength(1);
      // Someone who is not an owner is changed and removed as ever, and an owner can always be made.
      const [last] = await owners();
      expect(await setUserRole(platform.db, me.user!.id, "domain_admin")).toBe(true);
      expect(await setUserRole(platform.db, me.user!.id, "owner")).toBe(true);
      expect(await deleteUser(platform.db, last!)).toBe(true);
    } finally {
      await setRole("owner", me.user!.id);
      await env.DB.prepare("DELETE FROM users WHERE email IN ('dora@outside.test', 'erin@outside.test')").run();
    }
  });
});
