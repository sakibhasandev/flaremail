// The install counter: what a deployment's daily send stores, what turning
// counting off removes, and the public count.

import { beforeEach, describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import worker, { ACTIVE_MS, type Count } from "../src/index";

const BASE = "https://flaremail.sakibhasan.dev";
const ID = "0f8c3a52-6b1e-4c7d-9a2f-3e4b5c6d7e8f";
const OTHER = "9b2d4e61-1a3c-4f5e-8d7c-6b5a4f3e2d1c";

const call = (path: string, init: RequestInit = {}) => exports.default.fetch(new Request(`${BASE}${path}`, init));
const send = (id: string, body: unknown) =>
  call(`/v1/installs/${id}`, { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
const count = async () => (await (await call("/v1/count")).json()) as Count;

interface Row {
  id: string;
  version: string;
  first_seen: number;
  last_seen: number;
}
const rows = async () => (await env.DB.prepare("SELECT * FROM installs ORDER BY id").all<Row>()).results;

beforeEach(async () => {
  await env.DB.prepare("DELETE FROM installs").run();
});

describe("a deployment's send", () => {
  it("stores its ID and version, and nothing else", async () => {
    const res = await send(ID, { version: "0.2.11" });
    expect(res.status).toBe(204);
    const [row] = await rows();
    expect(Object.keys(row!).sort()).toEqual(["first_seen", "id", "last_seen", "version"]);
    expect(row).toMatchObject({ id: ID, version: "0.2.11" });
    expect(row!.first_seen).toBe(row!.last_seen);
  });

  it("updates the version and last seen the next day, keeping first seen", async () => {
    await send(ID, { version: "0.2.10" });
    await env.DB.prepare("UPDATE installs SET first_seen = first_seen - 86400000, last_seen = last_seen - 86400000").run();
    const [before] = await rows();
    await send(ID, { version: "0.2.11" });
    const [after] = await rows();
    expect(after!.version).toBe("0.2.11");
    expect(after!.first_seen).toBe(before!.first_seen);
    expect(after!.last_seen).toBeGreaterThan(before!.last_seen);
  });

  it("refuses an ID that is not a random UUID, or a body without a version", async () => {
    expect((await send("not-an-id", { version: "1.0.0" })).status).toBe(400);
    expect((await send(ID.toUpperCase(), { version: "1.0.0" })).status).toBe(400);
    expect((await send(ID, {})).status).toBe(400);
    expect((await send(ID, { version: "<script>" })).status).toBe(400);
    expect((await send(ID, { version: "1".repeat(2000) })).status).toBe(400);
    expect((await call(`/v1/installs/${ID}`, { method: "PUT", body: "{" })).status).toBe(400);
    expect(await rows()).toEqual([]);
  });

  it("refuses a large body by the length it declares, and stops reading one that declares none", async () => {
    // Called in this isolate, so the test sees how much of the body the counter asked for.
    const put = (body: BodyInit, headers: Record<string, string> = {}) =>
      worker.fetch(
        new Request(`${BASE}/v1/installs/${ID}`, { method: "PUT", headers, body, duplex: "half" } as RequestInit) as Parameters<typeof worker.fetch>[0],
        env,
      );

    let pulled = 0;
    const endless = () =>
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled++;
          if (pulled > 10_000) controller.close();
          else controller.enqueue(new Uint8Array(512).fill(0x20));
        },
      });
    expect((await put(endless(), { "Content-Length": "5120000" })).status).toBe(400);
    // A stream makes its first chunk ready before anyone reads it.
    expect(pulled).toBeLessThanOrEqual(1);
    pulled = 0;
    expect((await put(endless())).status).toBe(400);
    // 1024 bytes are allowed, in 512-byte chunks: the third chunk is one too many, give or take what the stream had ready.
    expect(pulled).toBeLessThan(10);
    expect(await rows()).toEqual([]);

    // A body within the limit is read whole, however it arrives.
    const small = new Blob([JSON.stringify({ version: "0.2.11" }), " ".repeat(1000)]).stream();
    expect((await put(small)).status).toBe(204);
    expect((await rows()).map((r) => r.version)).toEqual(["0.2.11"]);
  });

  it("is removed when the owner turns counting off", async () => {
    await send(ID, { version: "0.2.11" });
    await send(OTHER, { version: "0.2.11" });
    expect((await call(`/v1/installs/${ID}`, { method: "DELETE" })).status).toBe(204);
    expect((await rows()).map((r) => r.id)).toEqual([OTHER]);
    // Removing it again, or one never sent, is fine.
    expect((await call(`/v1/installs/${ID}`, { method: "DELETE" })).status).toBe(204);
  });
});

describe("the count", () => {
  it("counts installs heard from in the last week, by version, and every install", async () => {
    await send(ID, { version: "0.2.11" });
    await send(OTHER, { version: "0.2.10" });
    await send("5e6f7a8b-9c0d-4e1f-a2b3-c4d5e6f7a8b9", { version: "0.2.11" });
    await env.DB.prepare("UPDATE installs SET last_seen = ?1 WHERE id = ?2")
      .bind(Date.now() - ACTIVE_MS - 60_000, OTHER)
      .run();
    expect(await count()).toEqual({ active: 2, total: 3, versions: { "0.2.11": 2 } });
  });

  it("is public, and served as a shields.io badge", async () => {
    await send(ID, { version: "0.2.11" });
    const res = await call("/v1/count");
    expect(res.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(res.headers.get("Cache-Control")).toBe("public, max-age=3600");
    const badge = await (await call("/v1/badge")).json();
    expect(badge).toEqual({ schemaVersion: 1, label: "installs", message: "1", color: "f38020", cacheSeconds: 3600 });
  });

  it("is zero with no installs", async () => {
    expect(await count()).toEqual({ active: 0, total: 0, versions: {} });
  });

  it("cannot be changed with other methods", async () => {
    expect((await call("/v1/count", { method: "POST" })).status).toBe(405);
    expect((await call(`/v1/installs/${ID}`)).status).toBe(405);
    expect((await call("/v1/elsewhere")).status).toBe(404);
  });
});
