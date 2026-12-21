// Counting installs: what the daily send carries and when it goes (the counter
// answered by a stub), and the owner turning it off and on in Admin.

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstallCountStatus } from "@flaremail/api";
import { invalidateConfig, SETTING } from "@flaremail/core/config";
import { getSetting, removeSetting, setSetting } from "@flaremail/core/directory/directory";
import { COUNTER_URL, sendInstallCount, setInstallCount } from "@flaremail/core/install-count";
import { VERSION } from "@flaremail/core/version";
import { json, web, platform } from "./helpers";

const status = () => json<InstallCountStatus>(web("/v1/install-count"));
const turn = (enabled: unknown) => web("/v1/install-count", { method: "PUT", body: { enabled } });

const counter = new URL(COUNTER_URL).hostname;
const requests: { method: string; path: string; headers: string[]; body: string }[] = [];
let answer: () => Response = () => new Response(null, { status: 204 });

beforeAll(() => {
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.hostname !== counter) return real(input, init);
    requests.push({ method: req.method, path: url.pathname, headers: [...req.headers.keys()].sort(), body: await req.text() });
    return answer();
  });
});
afterAll(() => vi.restoreAllMocks());

async function setupDone(done: boolean): Promise<void> {
  if (done) await setSetting(platform.db, SETTING.setupCompletedAt, String(Date.now()));
  else await removeSetting(platform.db, SETTING.setupCompletedAt);
  invalidateConfig();
}

beforeEach(async () => {
  requests.length = 0;
  answer = () => new Response(null, { status: 204 });
  await removeSetting(platform.db, SETTING.installCount);
  await setupDone(true);
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("the daily send", () => {
  it("is on by default, and sends a random ID and the version, nothing else", async () => {
    expect(await status()).toMatchObject({ enabled: true, install_id: null, sent_at: null, version: VERSION });
    await sendInstallCount(platform);
    expect(requests).toHaveLength(1);
    const req = requests[0]!;
    expect(req.method).toBe("PUT");
    const id = req.path.split("/").pop()!;
    expect(req.path).toBe(`/v1/installs/${id}`);
    expect(id).toMatch(UUID);
    expect(JSON.parse(req.body)).toEqual({ version: VERSION });
    expect(req.headers).toEqual(["content-type", "user-agent"]);

    const s = await status();
    expect(s).toMatchObject({ enabled: true, install_id: id, send_error: null, counter_url: COUNTER_URL });
    expect(s.sent_at).toBeGreaterThan(Date.now() - 60_000);
  });

  it("keeps the same ID from day to day", async () => {
    await sendInstallCount(platform);
    await sendInstallCount(platform);
    expect(requests).toHaveLength(2);
    expect(requests[1]!.path).toBe(requests[0]!.path);
  });

  it("waits until setup is finished", async () => {
    await setupDone(false);
    await sendInstallCount(platform);
    expect(requests).toEqual([]);
    expect((await status()).install_id).toBeNull();
  });

  it("stores why a send failed, and tries again with the same ID", async () => {
    answer = () => new Response("down", { status: 503 });
    await sendInstallCount(platform);
    const failed = await status();
    expect(failed.send_error).toBe("The counter answered 503.");
    expect(failed.install_id).toMatch(UUID);

    answer = () => new Response(null, { status: 204 });
    await sendInstallCount(platform);
    expect(await status()).toMatchObject({ send_error: null, install_id: failed.install_id });
  });
});

describe("turning it off and on", () => {
  it("stops sending, and asks the counter to delete this install", async () => {
    await sendInstallCount(platform);
    const id = (await status()).install_id!;
    const off = await json<InstallCountStatus>(turn(false));
    expect(off).toMatchObject({ enabled: false, install_id: null, sent_at: null });
    expect(requests.at(-1)).toMatchObject({ method: "DELETE", path: `/v1/installs/${id}`, body: "" });

    requests.length = 0;
    await sendInstallCount(platform);
    expect(requests).toEqual([]);
    expect(await getSetting(platform.db, SETTING.installCount)).toBe(JSON.stringify({ enabled: false, id: null, at: null, error: null }));
  });

  it("turns off even when the counter cannot be reached", async () => {
    await sendInstallCount(platform);
    answer = () => new Response("down", { status: 503 });
    expect((await json<InstallCountStatus>(turn(false))).enabled).toBe(false);
  });

  it("sends at once under a new ID when turned on again", async () => {
    await sendInstallCount(platform);
    const first = (await status()).install_id;
    await turn(false);
    requests.length = 0;
    const on = await json<InstallCountStatus>(turn(true));
    expect(on.enabled).toBe(true);
    expect(on.install_id).toMatch(UUID);
    expect(on.install_id).not.toBe(first);
    expect(requests).toMatchObject([{ method: "PUT", path: `/v1/installs/${on.install_id}` }]);
  });

  it("sends nothing when turned on before setup is finished", async () => {
    // Called directly: the owner's own request to the web hostname marks setup finished.
    await setInstallCount(platform, false);
    await setupDone(false);
    requests.length = 0;
    expect(await setInstallCount(platform, true)).toMatchObject({ enabled: true, install_id: null });
    expect(requests).toEqual([]);
  });

  it("refuses anything but true or false", async () => {
    expect((await turn("no")).status).toBe(400);
    expect((await web("/v1/install-count", { method: "PUT", body: {} })).status).toBe(400);
  });
});
