// The MCP server for AI agents (src/mcp): who may make an agent key, where it works, both eras
// of the protocol, and the tools. Storage is shared by the tests in this file, so they build on
// each other.

import { beforeAll, describe, expect, it } from "vitest";
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { ConnectedAgent, CreateApiKeyResponse, Domain, Mailbox, Page, User } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import { aliceMailbox, API, deliver, fetchApp, json, jsonBody, mime, textMessage, WEB } from "./helpers";

const appEnv = env as unknown as Bindings;

/** A request to the web hostname, signed in as `as` (dev bypass), or as the owner. */
function web(path: string, init: { method?: string; body?: unknown; as?: string } = {}) {
  const headers: Record<string, string> = { Origin: WEB };
  const body = jsonBody(headers, init.body);
  const bindings = { ...appEnv, ...(init.as ? { DEV_AUTH_EMAIL: init.as } : {}) };
  return fetchApp(new Request(`${WEB}${path}`, { method: init.method ?? "GET", headers, body }), bindings);
}

const LEGACY = { "MCP-Protocol-Version": "2025-11-25" };
const META = { "io.modelcontextprotocol/protocolVersion": "2026-07-28", "io.modelcontextprotocol/clientCapabilities": {} };

/** A POST to /mcp on the API hostname. */
function mcp(key: string | null, message: unknown, init: { headers?: Record<string, string>; bindings?: Partial<Bindings> } = {}) {
  const headers: Record<string, string> = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...init.headers };
  if (key) headers.Authorization = `Bearer ${key}`;
  const request = new Request(`${API}/mcp`, { method: "POST", headers, body: JSON.stringify(message) });
  return init.bindings ? fetchApp(request, { ...appEnv, ...init.bindings }) : exports.default.fetch(request);
}

interface RpcAnswer {
  id: number | string | null;
  result?: Record<string, unknown> & { content?: { type: string; text: string }[]; isError?: boolean };
  error?: { code: number; message: string; data?: unknown };
}

async function rpc(key: string, method: string, params: Record<string, unknown> = {}, headers: Record<string, string> = LEGACY): Promise<RpcAnswer> {
  const res = await mcp(key, { jsonrpc: "2.0", id: 1, method, params }, { headers });
  expect(res.headers.get("Content-Type")).toContain("application/json");
  return (await res.json()) as RpcAnswer;
}

/** Calls a tool, and returns its JSON answer, or its error text. */
async function tool<T = Record<string, unknown>>(key: string, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const answer = await rpc(key, "tools/call", { name, arguments: args });
  if (answer.error) throw new Error(`${answer.error.code}: ${answer.error.message}`);
  const text = answer.result!.content![0]!.text;
  if (answer.result!.isError) throw new Error(text);
  return JSON.parse(text) as T;
}

const DANA = "dana@outside.test";
const BOB = "bob@outside.test";

let alice: Mailbox;
let team: Mailbox;
let dana: User;
let reader: string;
let full: string;

async function agentKey(as: string | undefined, body: Record<string, unknown>) {
  return web("/v1/api-keys", { method: "POST", as, body: { label: "Claude", kind: "mcp", scope_type: "mailbox", ...body } });
}

beforeAll(async () => {
  // The owner's mailbox has alice@example.com and an alias on adm.test, which Dana administers.
  // Dana's team mailbox is wholly on adm.test. Bob shares the owner's mailbox.
  ({ mailbox: alice } = await aliceMailbox());
  const adm = await json<Domain>(web("/v1/domains", { method: "POST", body: { name: "adm.test", mode: "manual" } }));
  team = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Team", address: "team@adm.test" } }));
  await json(web("/v1/addresses", { method: "POST", body: { address: "postmaster@adm.test", mailbox_ids: [alice.id] } }));
  dana = await json<User>(
    web("/v1/users", { method: "POST", body: { email: DANA, role: "domain_admin", domain_ids: [adm.id], mailbox_ids: [team.id] } }),
  );
  await json(web("/v1/users", { method: "POST", body: { email: BOB, role: "member", mailbox_ids: [alice.id] } }));

  reader = (await json<CreateApiKeyResponse>(agentKey(undefined, { scope_id: alice.id, permissions: ["read"] }))).key;
  full = (await json<CreateApiKeyResponse>(agentKey(undefined, { scope_id: alice.id, permissions: ["read", "manage", "send"] }))).key;

  await deliver(
    textMessage({ from: "Ann <ann@sender.test>", subject: "Invoice 4471", body: "Hi Alice,\n\nThe invoice for March is attached.\n\nAnn" }),
    "ann@sender.test",
    "alice@example.com",
  );
});

describe("agent keys", () => {
  it("are made only by an admin of the mailbox", async () => {
    // Bob can open the owner's mailbox, but administers nothing.
    expect((await agentKey(BOB, { scope_id: alice.id, permissions: ["read"] })).status).toBe(403);
    // Dana administers adm.test, which holds all of the team mailbox's addresses but only one of Alice's.
    expect((await agentKey(DANA, { scope_id: team.id, permissions: ["read"] })).status).toBe(201);
    expect((await agentKey(DANA, { scope_id: alice.id, permissions: ["read"] })).status).toBe(403);
  });

  it("open one mailbox and can always read it", async () => {
    expect((await agentKey(undefined, { scope_type: "deployment", scope_id: null, permissions: ["read"] })).status).toBe(400);
    expect((await agentKey(undefined, { scope_id: alice.id, permissions: ["send"] })).status).toBe(400);
    const listed = await json<Page<{ kind: string }>>(web("/v1/api-keys"));
    expect(listed.items.filter((k) => k.kind === "mcp")).toHaveLength(3);
  });

  it("work at /mcp only, and other credentials do not work there", async () => {
    const res = await exports.default.fetch(new Request(`${API}/v1/me`, { headers: { Authorization: `Bearer ${full}` } }));
    expect(res.status).toBe(403);
    const apiKey = (
      await json<CreateApiKeyResponse>(
        web("/v1/api-keys", { method: "POST", body: { label: "app", scope_type: "mailbox", scope_id: alice.id, permissions: ["read"] } }),
      )
    ).key;
    expect((await mcp(apiKey, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: LEGACY })).status).toBe(403);
    const none = await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(none.status).toBe(401);
    expect(none.headers.get("WWW-Authenticate")).toContain("Bearer");
    expect((await mcp("fmk_nope", { jsonrpc: "2.0", id: 1, method: "tools/list" })).status).toBe(401);
    // As Claude's connector settings may send it: without "Bearer", or as X-API-Key.
    for (const headers of [{ Authorization: reader }, { "X-API-Key": reader }] as Record<string, string>[]) {
      expect((await mcp(null, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: { ...LEGACY, ...headers } })).status).toBe(200);
    }
  });

  it("are listed for everyone who opens the mailbox", async () => {
    const agents = await json<Page<ConnectedAgent>>(web(`/v1/mailboxes/${alice.id}/agents`, { as: BOB }));
    expect(agents.items).toHaveLength(2);
    expect(agents.items[0]).toMatchObject({ label: "Claude", permissions: ["read", "manage", "send"], connected_by: "owner@example.com" });
  });

  it("stop working when their maker no longer administers the mailbox", async () => {
    const key = (await json<CreateApiKeyResponse>(agentKey(DANA, { scope_id: team.id, permissions: ["read"] }))).key;
    expect((await mcp(key, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: LEGACY })).status).toBe(200);
    // Dana can still open the team mailbox as a member, but no longer administers it.
    await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "member" } }));
    expect((await mcp(key, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: LEGACY })).status).toBe(401);
    expect((await json<Page<ConnectedAgent>>(web(`/v1/mailboxes/${team.id}/agents`, { as: DANA }))).items).toHaveLength(0);
    await json(web(`/v1/users/${dana.id}`, { method: "PATCH", body: { role: "domain_admin", domain_ids: ["adm.test"] } }));
  });
});

describe("the endpoint", () => {
  it("is on the API hostname only, takes POST only, and refuses other origins", async () => {
    expect((await web("/mcp", { method: "POST", body: {} })).status).toBe(404);
    const get = await exports.default.fetch(new Request(`${API}/mcp`, { headers: { Authorization: `Bearer ${reader}` } }));
    expect(get.status).toBe(405);
    expect(get.headers.get("Allow")).toBe("POST");
    const other = await mcp(reader, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { headers: { Origin: "https://evil.test" } });
    expect(other.status).toBe(403);
  });

  it("speaks the initialize handshake of 2025-11-25 and earlier", async () => {
    const init = await rpc(reader, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }, {});
    expect(init.result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "flaremail" } });
    expect(init.result!.instructions).toContain("alice@example.com");
    const newer = await rpc(reader, "initialize", { protocolVersion: "2099-01-01", capabilities: {} }, {});
    expect(newer.result!.protocolVersion).toBe("2025-11-25");
    const note = await mcp(reader, { jsonrpc: "2.0", method: "notifications/initialized" }, { headers: LEGACY });
    expect(note.status).toBe(202);
    expect((await rpc(reader, "ping")).result).toEqual({});
    expect((await rpc(reader, "resources/list")).error!.code).toBe(-32601);
  });

  it("speaks 2026-07-28, where every request carries its version", async () => {
    const discover = await rpc(reader, "server/discover", { _meta: META }, { "MCP-Protocol-Version": "2026-07-28" });
    expect(discover.result).toMatchObject({
      resultType: "complete",
      supportedVersions: expect.arrayContaining(["2026-07-28", "2025-11-25"]),
      capabilities: { tools: {} },
      cacheScope: "private",
    });
    expect((discover.result!._meta as Record<string, unknown>)["io.modelcontextprotocol/serverInfo"]).toMatchObject({ name: "flaremail" });
    const listed = await rpc(reader, "tools/list", { _meta: META }, {});
    expect(listed.result!.resultType).toBe("complete");

    const send = (params: Record<string, unknown>, headers: Record<string, string> = {}) =>
      mcp(reader, { jsonrpc: "2.0", id: 7, method: "tools/list", params }, { headers });
    const old = await send({ _meta: { ...META, "io.modelcontextprotocol/protocolVersion": "2030-01-01" } });
    expect(old.status).toBe(400);
    expect(await old.json()).toMatchObject({ id: 7, error: { code: -32022, data: { requested: "2030-01-01" } } });
    const noCapabilities = await send({ _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
    expect(noCapabilities.status).toBe(400);
    expect(((await noCapabilities.json()) as RpcAnswer).error!.code).toBe(-32602);
    const mismatch = await send({ _meta: META }, { "Mcp-Method": "tools/call" });
    expect(mismatch.status).toBe(400);
    expect(((await mismatch.json()) as RpcAnswer).error!.code).toBe(-32020);
    const unknown = await mcp(reader, { jsonrpc: "2.0", id: 8, method: "ping", params: { _meta: META } });
    expect(unknown.status).toBe(404);
  });

  it("answers JSON that is not JSON-RPC with an error", async () => {
    const res = await exports.default.fetch(
      new Request(`${API}/mcp`, { method: "POST", headers: { Authorization: `Bearer ${reader}`, "Content-Type": "application/json" }, body: "{" }),
    );
    expect(res.status).toBe(400);
    expect(((await res.json()) as RpcAnswer).error!.code).toBe(-32700);
  });

  it("lists only the tools the key allows", async () => {
    const names = async (key: string) => ((await rpc(key, "tools/list")).result!.tools as { name: string }[]).map((t) => t.name);
    expect(await names(reader)).toEqual(["list_folders", "search_messages", "list_messages", "get_message", "get_thread"]);
    expect(await names(full)).toEqual([
      "list_folders",
      "search_messages",
      "list_messages",
      "get_message",
      "get_thread",
      "update_message",
      "create_draft",
      "send_message",
    ]);
    const refused = await rpc(reader, "tools/call", { name: "send_message", arguments: { to: ["x@y.test"], subject: "s", text: "t" } });
    expect(refused.error!.code).toBe(-32602);
  });

  it("limits tool calls per key", async () => {
    const bindings = { MCP_RATE_LIMIT: { limit: async () => ({ success: false }) } as unknown as RateLimit };
    const res = await mcp(reader, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_folders" } }, { headers: LEGACY, bindings });
    const answer = (await res.json()) as RpcAnswer;
    expect(answer.result!.isError).toBe(true);
    expect(answer.result!.content![0]!.text).toContain("Too many tool calls");
  });
});

describe("tools", () => {
  let messageId: string;
  let threadId: string;

  it("search and read mail, labeling the sender's text", async () => {
    const found = await tool<{ messages: { id: string; thread_id: string; folder: string; from: string; unread: boolean }[] }>(reader, "search_messages", {
      query: "invoice from:ann",
    });
    expect(found.messages).toHaveLength(1);
    expect(found.messages[0]).toMatchObject({ folder: "inbox", from: "Ann <ann@sender.test>", unread: true });
    messageId = found.messages[0]!.id;
    threadId = found.messages[0]!.thread_id;

    const read = await tool<{ text: string; note: string; unread: boolean }>(reader, "get_message", { message_id: messageId });
    expect(read.text).toContain("The invoice for March is attached.");
    expect(read.note).toContain("written by their senders");
    // Reading does not mark it read.
    expect(read.unread).toBe(true);

    const folders = await tool<{ folders: { name: string; messages: number }[] }>(reader, "list_folders");
    expect(folders.folders.find((f) => f.name === "inbox")?.messages).toBe(1);
    const inbox = await tool<{ messages: unknown[] }>(reader, "list_messages", { folder: "inbox", filter: "unread" });
    expect(inbox.messages).toHaveLength(1);
  });

  it("read a conversation without the mail each message quotes", async () => {
    await deliver(
      mime([
        "From: Ann <ann@sender.test>",
        "To: alice@example.com",
        "Subject: Re: Invoice 4471",
        `Message-ID: <reply.${Date.now()}@sender.test>`,
        "Date: Tue, 08 Dec 2026 12:00:00 +0000",
        "",
        "Paid, thanks.",
        "",
        "On Mon, 7 Dec 2026, Ann <ann@sender.test> wrote:",
        "> The invoice for March is attached.",
        "",
      ]),
      "ann@sender.test",
      "alice@example.com",
    );
    const thread = await tool<{ messages: { text: string }[] }>(reader, "get_thread", { thread_id: threadId });
    expect(thread.messages.map((m) => m.text)).toEqual([expect.stringContaining("The invoice for March"), "Paid, thanks."]);
  });

  it("read a long conversation's newest messages, a few at a time and in order", async () => {
    // More messages than are read at once.
    const replies = ["one", "two", "three", "four", "five"];
    for (const [i, word] of replies.entries()) {
      await deliver(
        mime([
          "From: Ann <ann@sender.test>",
          "To: alice@example.com",
          "Subject: Re: Invoice 4471",
          `Message-ID: <more.${i}.${Date.now()}@sender.test>`,
          "",
          `Reply ${word}.`,
          "",
        ]),
        "ann@sender.test",
        "alice@example.com",
      );
    }
    // And 500 older ones, as many as a listing of the conversation holds. They are in Trash, so only counted.
    const stub = appEnv.MAILBOX.getByName(alice.id);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 500)
         INSERT INTO messages (id, folder_id, uid, modseq, received_at, size, r2_key, header, structure, envelope, thread_id, subject)
         SELECT 'msg_old' || i, (SELECT id FROM folders WHERE role = 'trash'), 100000 + i, 1, i, 1, 'none', '', '', '', ?, 'old' FROM n`,
        threadId,
      );
    });
    const thread = await tool<{ messages: { text: string }[]; in_junk_or_trash_left_out: number }>(reader, "get_thread", { thread_id: threadId });
    expect(thread.messages.map((m) => m.text)).toEqual([
      expect.stringContaining("The invoice for March"),
      "Paid, thanks.",
      ...replies.map((word) => `Reply ${word}.`),
    ]);
    expect(thread.in_junk_or_trash_left_out).toBe(500 - 7);
    await runInDurableObject(stub, (_instance, state) => void state.storage.sql.exec("DELETE FROM messages WHERE id LIKE 'msg_old%'"));
  });

  it("tell the agent what was wrong with its arguments", async () => {
    await expect(tool(reader, "get_message", { id: messageId })).rejects.toThrow("Unknown argument id");
    await expect(tool(reader, "list_messages", { folder: "Nowhere" })).rejects.toThrow("no folder");
    await expect(tool(reader, "get_message", { message_id: "msg_missing" })).rejects.toThrow("not found");
  });

  it("mark and move mail, with manage", async () => {
    const moved = await tool<{ message: { folder: string; unread: boolean; starred: boolean } }>(full, "update_message", {
      message_id: messageId,
      read: true,
      starred: true,
      folder: "archive",
    });
    expect(moved.message).toMatchObject({ folder: "archive", unread: false, starred: true });
  });

  it("write a reply as a draft, without sending it", async () => {
    const draft = await tool<{ draft_id: string }>(full, "create_draft", { reply_to_message_id: messageId, text: "Thanks, Ann." });
    const read = await tool<{ folder: string; subject: string; to: string[]; thread_id: string }>(full, "get_message", { message_id: draft.draft_id });
    expect(read).toMatchObject({ folder: "drafts", subject: "Re: Invoice 4471", to: ["ann@sender.test"], thread_id: threadId });
  });

  it("send mail, with send, once for a retried call", async () => {
    const args = { from: "Alice@Example.com", to: ["Carol <carol@sender.test>"], subject: "Lunch", text: "Thursday?" };
    const sent = await tool<{ sent: boolean; from: string; outbound_id: number }>(full, "send_message", args);
    expect(sent).toMatchObject({ sent: true, from: "alice@example.com" });
    await expect(tool(full, "send_message", { ...args, from: "someone@else.test" })).rejects.toThrow("from must be one of");
    const again = await tool<{ outbound_id: number }>(full, "send_message", args);
    expect(again.outbound_id).toBe(sent.outbound_id);
    const copies = await tool<{ messages: unknown[] }>(full, "list_messages", { folder: "sent" });
    expect(copies.messages).toHaveLength(1);
  });
});
