// The MailImport object restarting a run whose alarm was lost.

import { describe, expect, it } from "vitest";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { ImportJob } from "@flaremail/api";
import type { MailImport } from "../src/index";
import type { ImportState } from "@flaremail/core/import/run";

function state(status: ImportJob["status"]): ImportState {
  const job: ImportJob = {
    id: "imp_lost", mailbox_id: "mbx_gone", provider: "other", account: "u", host: "h", status, retry_at: null,
    imported: 0, duplicates: 0, skipped: 0, total: 0, folders: [], error: null, created_at: 0, updated_at: 0, finished_at: null,
  };
  const config = { host: "h", port: 993, security: "tls" as const, username: "u", password: "p", include_trash_and_junk: false };
  return { job, config, folders: null, failures: 0, crashes: 0, running_since: null };
}

/** An import object holding `status`, with an alarm at `alarm` or none. */
async function seeded(name: string, status: ImportJob["status"] | null, alarm: number | null) {
  const stub = env.IMPORTS.getByName(name);
  await runInDurableObject(stub, async (_instance: MailImport, ctx) => {
    if (status) await ctx.storage.put("state", state(status));
    if (alarm !== null) await ctx.storage.setAlarm(alarm);
  });
  return stub;
}

describe("restarting a run after a lost alarm", () => {
  it("schedules a run at once for an import that is running or waiting with nothing scheduled", async () => {
    for (const status of ["running", "waiting"] as const) {
      const stub = await seeded(`lost-${status}`, status, null);
      const before = Date.now();
      // Read in the same call, before the alarm can fire.
      const alarm = await runInDurableObject(stub, async (instance: MailImport, ctx) => {
        await instance.ensureScheduled();
        return ctx.storage.getAlarm();
      });
      expect(alarm).toBeGreaterThanOrEqual(before - 1000);
      expect(alarm).toBeLessThanOrEqual(Date.now());
      // The mailbox is gone, so the run cancels the import.
      await runDurableObjectAlarm(stub);
    }
  });

  it("leaves an alarm that is already set", async () => {
    const later = Date.now() + 60 * 60_000;
    const stub = await seeded("scheduled", "waiting", later);
    await stub.ensureScheduled();
    expect(await runInDurableObject(stub, (_instance: MailImport, ctx) => ctx.storage.getAlarm())).toBe(later);
    await runDurableObjectAlarm(stub);
  });

  it("schedules nothing for an import that ended, or one it knows nothing of", async () => {
    for (const [name, status] of [["ended-done", "done"], ["ended-failed", "failed"], ["unknown", null]] as const) {
      const stub = await seeded(name, status, null);
      await stub.ensureScheduled();
      expect(await runInDurableObject(stub, (_instance: MailImport, ctx) => ctx.storage.getAlarm())).toBeNull();
    }
  });
});
