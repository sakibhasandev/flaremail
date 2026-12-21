// A second platform, with nothing of Cloudflare's: flaremail in one Node process, with SQLite
// databases in memory and Maps for the rest. platform.test.ts runs flaremail on it, to show that
// what platform/index.ts asks for is all that flaremail needs.
//
// It is for tests. It keeps nothing, trusts a header for who is signed in, and its queue and
// timers run only when the test says so.

import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { BaseSQLiteDatabase, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as directorySchema from "../src/directory/schema";
import { handleJobs } from "../src/engine";
import { MailImport } from "../src/import/job";
import { ApiError } from "../src/lib/errors";
import { Mailbox } from "../src/mailbox/mailbox";
import type {
  Db,
  FileStore,
  HostedObject,
  ImportHandle,
  ImportHost,
  LiveSockets,
  MailboxHandle,
  MailboxHost,
  OutgoingMessage,
  Platform,
  ServerAddress,
  Timer,
  Transport,
} from "../src/platform";
import type { EventsMessage } from "../src/queues/events";

// ---------------------------------------------------------------- SQLite

// The directory's are in apps/worker (drizzle.directory.config.ts says why).
const MIGRATIONS = { directory: "../../../apps/worker/migrations/directory", mailbox: "../migrations/mailbox" };
const migrations = (folder: keyof typeof MIGRATIONS) => readMigrationFiles({ migrationsFolder: new URL(MIGRATIONS[folder], import.meta.url).pathname });

function openDatabase(folder: keyof typeof MIGRATIONS): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  for (const m of migrations(folder)) for (const statement of m.sql) sqlite.exec(statement);
  return sqlite;
}

function transaction<T>(sqlite: DatabaseSync, change: () => T): T {
  sqlite.exec("BEGIN");
  try {
    const result = change();
    sqlite.exec("COMMIT");
    return result;
  } catch (err) {
    sqlite.exec("ROLLBACK");
    throw err;
  }
}

/** A statement whose rows are arrays of columns, as Drizzle reads them. */
function rowArrays(sqlite: DatabaseSync, query: string) {
  const statement = sqlite.prepare(query);
  statement.setReturnArrays(true);
  return statement;
}

function directoryDb(): Db {
  const sqlite = openDatabase("directory");
  const run = (query: string, params: unknown[], method: string) => {
    const statement = rowArrays(sqlite, query);
    const values = params as SQLInputValue[];
    if (method === "get") return { rows: statement.get(...values) as unknown as unknown[] };
    if (method === "run") return statement.run(...values), { rows: [] };
    return { rows: statement.all(...values) as unknown as unknown[] };
  };
  return drizzle(
    async (query, params, method) => run(query, params, method) as { rows: unknown[] },
    async (batch) => transaction(sqlite, () => batch.map((q) => run(q.sql, q.params, q.method) as { rows: unknown[] })),
    { schema: directorySchema },
  ) as unknown as Db;
}

/** Drizzle's synchronous database over node:sqlite, whose statements differ little from better-sqlite3's. */
function mailboxDb(sqlite: DatabaseSync): MailboxHost["db"] {
  const client = { prepare: (query: string) => Object.assign(sqlite.prepare(query), { raw: () => rowArrays(sqlite, query) }) };
  const dialect = new SQLiteSyncDialect();
  // eslint-disable-next-line typescript/no-explicit-any
  return new BaseSQLiteDatabase("sync", dialect, new BetterSQLiteSession(client as any, dialect, undefined) as any, undefined);
}

// ---------------------------------------------------------------- objects

/** Objects of one kind, each with a timer that goes off in runTimers(). */
class LocalObjects<T extends HostedObject> {
  private made = new Map<string, Promise<T>>();
  private timers = new Map<string, number>();

  constructor(private make: (id: string, timer: Timer, forget: () => void) => Promise<T>) {}

  open(id: string): Promise<T> {
    let object = this.made.get(id);
    if (!object) {
      const timer: Timer = {
        get: async () => this.timers.get(id) ?? null,
        set: async (at) => void this.timers.set(id, at),
        clear: async () => void this.timers.delete(id),
      };
      object = this.make(id, timer, () => this.made.delete(id));
      this.made.set(id, object);
    }
    return object;
  }

  /** The object's methods, with arguments and results copied, as they would be on their way to another process. */
  handle(id: string): object {
    return new Proxy(
      {},
      {
        get: (_, method) => async (...args: unknown[]) => {
          const object = (await this.open(id)) as unknown as Record<PropertyKey, (...args: unknown[]) => unknown>;
          return structuredClone(await object[method]!(...structuredClone(args)));
        },
      },
    );
  }

  /** Runs the timers due by `now`, once each. */
  async runTimers(now: number): Promise<number> {
    const due = [...this.timers].filter(([, at]) => at <= now);
    for (const [id] of due) {
      this.timers.delete(id);
      await (await this.open(id)).onTimer();
    }
    return due.length;
  }
}

// ---------------------------------------------------------------- the platform

function memoryFiles(): FileStore & { stored: Map<string, { bytes: Uint8Array<ArrayBuffer>; uploaded: Date }> } {
  const stored = new Map<string, { bytes: Uint8Array<ArrayBuffer>; uploaded: Date }>();
  return {
    stored,
    async put(key, bytes) {
      stored.set(key, { bytes: new Uint8Array(bytes), uploaded: new Date() });
    },
    async get(key, range) {
      const file = stored.get(key);
      if (!file) return null;
      const part = new Response(range ? file.bytes.slice(range.offset, range.offset + range.length) : file.bytes);
      return { size: file.bytes.length, body: part.body!, arrayBuffer: () => part.arrayBuffer() };
    },
    async delete(keys) {
      for (const key of [keys].flat()) stored.delete(key);
    },
    async list({ prefix, cursor = "", limit = 1000 }) {
      const keys = [...stored.keys()].filter((k) => k.startsWith(prefix) && k > cursor).sort();
      const page = keys.slice(0, limit);
      return { files: page.map((key) => ({ key, uploaded: stored.get(key)!.uploaded })), cursor: keys.length > limit ? page.at(-1) : undefined };
    },
  };
}

/** Who a request is signed in as. */
export const SIGNED_IN = "X-Signed-In-As";

interface LocalPlatform extends Platform {
  files: ReturnType<typeof memoryFiles>;
  /** What was sent, in order. */
  sent: (OutgoingMessage & { providerId: string })[];
  /** What each mailbox's open live updates received. */
  liveUpdates: Map<string, string[]>;
  /** Runs queued jobs until none are left, and returns what they were. */
  runJobs(): Promise<EventsMessage[]>;
  /** Runs the objects' timers due by `now`, and returns how many went off. */
  runTimers(now?: number): Promise<number>;
}

/** A platform with nothing stored. `dial` answers its outbound connections. */
export function localPlatform(dial: (server: ServerAddress) => Transport): LocalPlatform {
  const queue: EventsMessage[] = [];
  const sent: LocalPlatform["sent"] = [];
  const liveUpdates: LocalPlatform["liveUpdates"] = new Map();

  const mailboxes = new LocalObjects<Mailbox>(async (id, timer, forget) => {
    const sqlite = openDatabase("mailbox");
    const live: LiveSockets = {
      count: () => (liveUpdates.has(id) ? 1 : 0),
      send: (text) => void liveUpdates.get(id)?.push(text),
      close: () => void liveUpdates.delete(id),
    };
    const mailbox = new Mailbox(
      {
        db: mailboxDb(sqlite),
        transaction: (change) => transaction(sqlite, change),
        rows: <T>(query: string) => sqlite.prepare(query).iterate() as Iterable<T>,
        timer,
        live,
        deleteAll: async () => forget(),
      },
      platform,
    );
    await mailbox.start();
    return mailbox;
  });

  const imports = new LocalObjects<MailImport>(async (_id, timer) => {
    const values = new Map<string, unknown>();
    const store: ImportHost["store"] = {
      get: async <T>(key: string) => structuredClone(values.get(key)) as T | undefined,
      put: async (key, value) => void values.set(key, structuredClone(value)),
    };
    return new MailImport({ store, timer, deleteAll: async () => values.clear() }, platform);
  });

  const unavailable = async (): Promise<never> => {
    throw new ApiError(503, "not_configured", "This platform does not have that.");
  };

  const platform: LocalPlatform = {
    vars: { WEB_HOSTNAME: "mail.test", OWNER_EMAIL: "owner@example.com" },
    hostSettings: [],
    db: directoryDb(),
    files: memoryFiles(),
    jobs: {
      send: async (job) => void queue.push(structuredClone(job)),
      sendBatch: async (jobs) => void queue.push(...structuredClone(jobs)),
    },
    mailboxes: {
      get: (id) => mailboxes.handle(id) as MailboxHandle,
      async live(id) {
        liveUpdates.set(id, [(await mailboxes.open(id)).greeting()]);
        return new Response(null, { status: 204 });
      },
    },
    imports: { get: (id) => imports.handle(id) as ImportHandle },
    signIn: {
      async identify(request) {
        const email = request.headers.get(SIGNED_IN);
        if (!email) throw new ApiError(401, "unauthorized", "Not signed in.");
        return { email };
      },
      credential: (request) => ({ [SIGNED_IN]: request.headers.get(SIGNED_IN) ?? "" }),
      peopleChanged: async () => {},
    },
    mail: {
      async send(message) {
        const providerId = `sent-${sent.length + 1}`;
        sent.push({ ...message, providerId });
        return { providerId, messageId: `<${providerId}@relay.test>` };
      },
      sendMime: unavailable,
    },
    inbound: { authServId: "mx.mail.test" },
    domains: {
      automatic: async () => false,
      setUp: unavailable,
      manualSteps: () => ({ zone_id: null, zone_name: null, status: "active", setup: [], warnings: [], sending_subdomain_id: null }),
      tearDown: async () => {},
      addRoute: async () => null,
      removeRoute: async () => {},
    },
    proxyDns: { check: unavailable, point: unavailable },
    ai: null,
    vectors: {
      check: unavailable,
      createIndex: unavailable,
      deleteIndex: unavailable,
      upsert: unavailable,
      delete: unavailable,
      query: unavailable,
      isMissingIndex: () => false,
    },
    assets: { fetch: async () => new Response("<!doctype html><title>flaremail</title>", { headers: { "Content-Type": "text/html" } }) },
    sockets: { dial, reachable: async () => false },
    toolCallLimit: null,
    clientAddress: () => null,
    apiUrl: async () => "https://api.mail.test",
    hostStatus: async () => ({
      access: { team_domain: null, audience_set: false, managed_policy: false },
      cloudflare_api: { token_set: false, account_id: null },
      raw_send_mode: "binding",
    }),
    sent,
    liveUpdates,
    async runJobs() {
      const ran: EventsMessage[] = [];
      while (queue.length) {
        const body = queue.shift()!;
        ran.push(body);
        let done = false;
        await handleJobs([{ body, attempts: 1, ack: () => void (done = true), retry: () => {} }], platform);
        if (!done) throw new Error(`The job ${body.kind} was not acknowledged.`);
      }
      return ran;
    },
    runTimers: async (now = Date.now()) => (await mailboxes.runTimers(now)) + (await imports.runTimers(now)),
  };
  return platform;
}
