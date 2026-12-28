// The MailImport object: one per IMAP import, reached by import ID (Platform.imports).
//
// It holds the import's settings (including the provider password, until
// the import ends) and its position in each folder, and runs the import in
// steps from its timer: each run connects, imports for up to a minute, saves
// its place and schedules the next. A run that fails for a reason that may
// pass waits and tries again. After each step it publishes the job's
// progress to the directory's `imports` table, which the API reads.
//
// When the import ends, for any reason, the object deletes everything it
// stored, so the password is kept no longer than needed.

import { eq } from "drizzle-orm";
import type { ImportErrorCode, ImportJob, ImportProviderId } from "@flaremail/api";
import type { HostedObject, ImportHost, Platform } from "../platform";
import { getMailbox } from "../directory/directory";
import { imports } from "../directory/schema";
import { ApiError } from "../lib/errors";
import { deleteUnreferenced, putRaw } from "../mail/ingest";
import { ImapError, connectAndLogin, quoteMessage, type ImapClient } from "./imap";
import { AllMailHidden, ImportStopped, MailboxFull, progressOf, runImport, summarize, type ImportConfig, type ImportState } from "./run";

/** How long one run imports before it saves and schedules the next. */
const RUN_MS = 60_000;
/** How much one run downloads at most, to stay well inside the CPU limit for parsing. */
const RUN_BYTES = 150 * 1024 * 1024;
const GROUP_SIZE = 25;
/** Waits after temporary failures in a row; the import fails after the last. */
const BACKOFF_MS = [60_000, 2 * 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
/** Gmail limits IMAP downloads per day; its limit resets within a day. */
const LIMIT_WAIT_MS = 60 * 60_000;
/**
 * Waits for a provider's limit in a row, with nothing copied between them, before the import
 * fails: two days, twice what a daily limit takes to pass. An answer worded like a limit can be
 * permanent, such as a locked account's, and the import must not sign in every hour, with the
 * password kept, for ever.
 */
export const MAX_LIMIT_WAITS = 48;
/** A run that has not saved for this long has stopped; the next request starts another. */
export const STALE_MS = 10 * 60_000;

interface StartImportInput {
  id: string;
  mailbox_id: string;
  provider: ImportProviderId;
  config: ImportConfig;
}

function describeError(err: unknown, host: string): { code: ImportErrorCode; message: string } {
  if (err instanceof MailboxFull) {
    return {
      code: "mailbox_full",
      message: "The mailbox is full. Make room or raise its storage limit, then start the import again; it continues where it stopped.",
    };
  }
  if (err instanceof AllMailHidden) {
    return {
      code: "all_mail_hidden",
      message:
        "Gmail hides All Mail from mail apps, and the import reads your mail from there. In Gmail, open Settings, then Labels, tick Show in IMAP next to All Mail, and start the import again.",
    };
  }
  if (err instanceof ImapError) {
    switch (err.kind) {
      case "auth":
        return { code: "auth_failed", message: `${host} refused the sign-in (${quoteMessage(err.message)}). Start the import again with a new password.` };
      case "limit":
        return { code: "provider_limit", message: `${host} is limiting downloads for now (${quoteMessage(err.message)}).` };
      case "connection":
        return { code: "connection_failed", message: `The connection to ${host} failed (${quoteMessage(err.message)}).` };
      case "protocol":
        return { code: "protocol", message: `${host} gave an answer the import could not use (${quoteMessage(err.message)}).` };
    }
  }
  return { code: "internal", message: err instanceof Error ? err.message : "Something went wrong." };
}

/** The methods that the import's host calls, not its callers. */
export const IMPORT_HOST_CALLS = ["onTimer"] as const;
export type ImportHostCalls = (typeof IMPORT_HOST_CALLS)[number];

export class MailImport implements HostedObject {
  /** Set by cancel(), so a run in progress stops instead of saving. */
  private stopped = false;

  constructor(
    private host: ImportHost,
    private env: Platform,
  ) {}

  private async load(): Promise<ImportState | null> {
    return (await this.host.store.get<ImportState>("state")) ?? null;
  }

  private async publish(job: ImportJob): Promise<void> {
    await this.env.db
      .update(imports)
      .set({ status: job.status, job, updated_at: job.updated_at })
      .where(eq(imports.id, job.id));
  }

  private async save(state: ImportState): Promise<void> {
    if (this.stopped) throw new ImportStopped();
    state.job.updated_at = Date.now();
    summarize(state);
    await this.host.store.put("state", state);
    await this.publish(state.job);
  }

  /**
   * Checks the server and the password, so a mistake shows at once, then
   * records the job and schedules its first run. Throws an ImapError when
   * the server cannot be reached or refuses the sign-in.
   */
  async start(input: StartImportInput): Promise<ImportJob> {
    const { host, port } = input.config;
    try {
      const client = await connectAndLogin(this.env.sockets, input.config, input.config.username, input.config.password);
      await client.logout();
    } catch (err) {
      // Only the message crosses RPC, so turn it into an API error here.
      const e = err instanceof ImapError ? err : new ImapError("connection", String(err));
      if (e.kind === "auth") {
        throw new ApiError(400, "bad_request", `${host} refused the sign-in (${quoteMessage(e.message)}). Check the username and password.`);
      }
      if (e.kind === "limit") throw new ApiError(429, "rate_limited", `${host} is limiting this account for now (${quoteMessage(e.message)}).`);
      throw new ApiError(502, "connection_failed", `Could not connect to ${host} on port ${port}: ${quoteMessage(e.message)}.`);
    }
    const now = Date.now();
    const job: ImportJob = {
      id: input.id,
      mailbox_id: input.mailbox_id,
      provider: input.provider,
      account: input.config.username,
      host: input.config.host,
      status: "running",
      retry_at: null,
      imported: 0,
      duplicates: 0,
      skipped: 0,
      total: 0,
      folders: [],
      error: null,
      created_at: now,
      updated_at: now,
      finished_at: null,
    };
    const state: ImportState = { job, config: input.config, folders: null, failures: 0, crashes: 0, running_since: null, limit_waits: 0 };
    // The row first: it is what the API lists and stops an import by. Were the state stored
    // first and the row then refused, the password would stay here with nothing to reach it by.
    await this.env.db
      .insert(imports)
      .values({
        id: job.id,
        mailbox_id: job.mailbox_id,
        account: job.account.toLowerCase(),
        host: job.host.toLowerCase(),
        status: job.status,
        job,
        created_at: now,
        updated_at: now,
      });
    try {
      await this.host.store.put("state", state);
      await this.host.timer.set(now);
    } catch (err) {
      // Neither half is left without the other: no password without a row, no row without a run.
      await this.host.timer.clear().catch(() => undefined);
      await this.host.deleteAll().catch(() => undefined);
      await this.env.db.delete(imports).where(eq(imports.id, job.id)).catch(() => undefined);
      throw err;
    }
    return job;
  }

  /** Stops the import and deletes what it stored. Mail already imported stays. */
  async cancel(): Promise<void> {
    this.stopped = true;
    await this.host.timer.clear();
    await this.host.deleteAll();
  }

  /** Starts a run if the import is active but nothing is scheduled, for example after a lost timer. */
  async ensureScheduled(): Promise<void> {
    const state = await this.load();
    if (!state || (state.job.status !== "running" && state.job.status !== "waiting")) return;
    if ((await this.host.timer.get()) === null) await this.host.timer.set(Date.now());
  }

  /** One run of the import. */
  async onTimer(): Promise<void> {
    const state = await this.load();
    if (!state || (state.job.status !== "running" && state.job.status !== "waiting")) return;
    const mailbox = await getMailbox(this.env.db, state.job.mailbox_id);
    if (!mailbox) {
      // The mailbox was deleted, and its imports with it.
      await this.cancel();
      return;
    }
    if (state.running_since !== null) state.crashes++;
    state.running_since = Date.now();
    state.job.status = "running";
    state.job.retry_at = null;
    let client: ImapClient | null = null;
    const before = progressOf(state);
    try {
      await this.save(state);
      client = await connectAndLogin(this.env.sockets, state.config, state.config.username, state.config.password);
      const outcome = await runImport(state, {
        client,
        mailbox: this.env.mailboxes.get(mailbox.id),
        putRaw: (raw) => putRaw(this.env, mailbox.id, raw),
        deleteRaw: (keys) => deleteUnreferenced(this.env, mailbox.id, keys),
        quotaBytes: mailbox.quota_bytes,
        save: (s) => this.save(s),
        now: () => Date.now(),
        deadline: Date.now() + RUN_MS,
        maxBytes: RUN_BYTES,
        groupSize: state.crashes > 0 ? 1 : GROUP_SIZE,
        skipNext: state.crashes >= 3,
      });
      state.failures = 0;
      state.limit_waits = 0;
      state.crashes = 0;
      state.running_since = null;
      state.job.error = null;
      if (outcome === "done") {
        await this.finish(state, "done", null);
      } else {
        await this.save(state);
        await this.host.timer.set(Date.now() + 1000);
      }
    } catch (err) {
      if (err instanceof ImportStopped || this.stopped) return;
      state.running_since = null;
      state.crashes = 0;
      // A run that copied something before it failed counts as progress: a provider that drops
      // every session after some mail still gets the whole account across, and only failures
      // with nothing between them add up to giving up.
      if (progressOf(state) > before) {
        state.failures = 0;
        state.limit_waits = 0;
      }
      await this.handleFailure(state, err);
    } finally {
      await client?.logout();
    }
  }

  private async handleFailure(state: ImportState, err: unknown): Promise<void> {
    const error = describeError(err, state.config.host);
    if (error.code === "internal") console.error("import failed", state.job.id, err);
    // Trying again does not help until the person changes something.
    if (error.code === "auth_failed" || error.code === "mailbox_full" || error.code === "all_mail_hidden") {
      await this.finish(state, "failed", error);
      return;
    }
    let wait: number;
    if (error.code === "provider_limit") {
      state.limit_waits = (state.limit_waits ?? 0) + 1;
      if (state.limit_waits > MAX_LIMIT_WAITS) {
        const message = `${error.message} It has said so for two days with nothing copied, so the import stopped. Start it again once the account can be read.`;
        await this.finish(state, "failed", { code: error.code, message });
        return;
      }
      wait = LIMIT_WAIT_MS;
    } else {
      state.failures++;
      if (state.failures > BACKOFF_MS.length) {
        await this.finish(state, "failed", error);
        return;
      }
      wait = BACKOFF_MS[state.failures - 1]!;
    }
    state.job.status = "waiting";
    state.job.error = error;
    state.job.retry_at = Date.now() + wait;
    await this.save(state);
    await this.host.timer.set(state.job.retry_at);
  }

  private async finish(state: ImportState, status: "done" | "failed", error: ImportJob["error"]): Promise<void> {
    if (this.stopped) return;
    const now = Date.now();
    summarize(state);
    state.job.status = status;
    state.job.error = error;
    state.job.retry_at = null;
    state.job.finished_at = now;
    state.job.updated_at = now;
    await this.publish(state.job);
    // The password and positions are no longer needed; the directory keeps the summary.
    await this.host.timer.clear();
    await this.host.deleteAll();
  }
}
