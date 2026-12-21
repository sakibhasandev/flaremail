// The Durable Objects: one per mailbox and one per import. Each only holds the object that does
// the work (mailbox/mailbox.ts and import/job.ts in @flaremail/core) and gives it Cloudflare's
// storage, alarm and WebSockets to run on.
//
// index.ts exports them under the names wrangler.jsonc gives them, `Mailbox` and `MailImport`.
// A deployment's mailboxes are stored under those names, so they must not change.

import { DurableObject } from "cloudflare:workers";
import { drizzle, type DrizzleSqliteDODatabase } from "drizzle-orm/durable-sqlite";
import { migrate } from "drizzle-orm/durable-sqlite/migrator";
import migrations from "@flaremail/core/migrations/mailbox/migrations.js";
import { IMPORT_HOST_CALLS, MailImport } from "@flaremail/core/import/job";
import { Mailbox, MAILBOX_HOST_CALLS } from "@flaremail/core/mailbox/mailbox";
import type { LiveSockets, Timer } from "@flaremail/core/platform";
import type { Bindings } from "./bindings";
import { cloudflarePlatform } from "./platform";

const alarmTimer = (storage: DurableObjectStorage): Timer => ({
  get: () => storage.getAlarm(),
  set: (at) => storage.setAlarm(at),
  clear: () => storage.deleteAlarm(),
});

/** What the runtime calls on a Durable Object, which the object it holds must not name a method after. */
const RUNTIME_CALLS = new Set(["fetch", "alarm", "webSocketMessage", "webSocketClose", "webSocketError"]);

/**
 * The base of a Durable Object that holds an object of the class `held`: a Durable Object with
 * that class's methods, each passed on to `this.held`. RPC reaches only the methods of a class,
 * not what its fields hold. Those in `hostCalls` are left out: the Durable Object calls them itself.
 */
function objectHolding<T extends object, HostCall extends keyof T & string>(held: { prototype: T }, hostCalls: readonly HostCall[]) {
  abstract class Holder extends DurableObject<Bindings> {
    abstract readonly held: T;
  }
  for (const name of Object.getOwnPropertyNames(held.prototype)) {
    if (name === "constructor" || (hostCalls as readonly string[]).includes(name)) continue;
    if (name in Holder.prototype || RUNTIME_CALLS.has(name)) throw new Error(`${name} is a method of the Durable Object itself.`);
    Object.defineProperty(Holder.prototype, name, {
      configurable: true,
      writable: true,
      value(this: { held: Record<string, (...args: unknown[]) => unknown> }, ...args: unknown[]) {
        return this.held[name]!(...args);
      },
    });
  }
  return Holder as unknown as abstract new (ctx: DurableObjectState, env: Bindings) => DurableObject<Bindings> & Omit<T, HostCall>;
}

// ---------------------------------------------------------------- mailboxes

/**
 * Stops a mailbox made before flaremail used Drizzle's migrations. Its tables
 * were created by hand-written SQL and versioned by `meta.schema_version`; the
 * migrator would try to create them again and fail with "table already
 * exists". Its data is not converted: such a deployment starts again with a
 * new D1 database and new mailboxes.
 */
export function refuseLegacySchema(storage: SqlStorage): void {
  const tables = new Set(
    storage
      .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('__drizzle_migrations', 'meta', 'folders', 'messages')")
      .toArray()
      .map((r) => r.name),
  );
  if (tables.has("__drizzle_migrations") || tables.size === 0) return;
  throw new Error(
    "This mailbox was created by a version of flaremail from before its storage moved to Drizzle migrations " +
      "(commit 1467d77, \"Use Drizzle ORM for D1 and the Mailbox objects\"), and this version cannot open it. " +
      "Its data is not converted: the deployment needs a fresh D1 database and new mailboxes.",
  );
}

function sockets(ctx: DurableObjectState): LiveSockets {
  const each = (act: (ws: WebSocket) => void) => {
    for (const ws of ctx.getWebSockets()) {
      try {
        act(ws);
      } catch {
        // The socket closed; the runtime removes it.
      }
    }
  };
  return {
    count: () => ctx.getWebSockets().length,
    send: (text) => each((ws) => ws.send(text)),
    close: (reason) => each((ws) => ws.close(1000, reason)),
  };
}

export class MailboxObject extends objectHolding(Mailbox, MAILBOX_HOST_CALLS) {
  readonly held: Mailbox;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    const { storage } = ctx;
    const db: DrizzleSqliteDODatabase = drizzle(storage);
    this.held = new Mailbox(
      {
        db,
        transaction: (change) => storage.transactionSync(change),
        rows: (query) => storage.sql.exec(query),
        timer: alarmTimer(storage),
        live: sockets(ctx),
        deleteAll: () => storage.deleteAll(),
      },
      cloudflarePlatform(env),
    );
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    ctx.blockConcurrencyWhile(async () => {
      refuseLegacySchema(storage.sql);
      await migrate(db, migrations);
      await this.held.start();
    });
  }

  /** Accepts a WebSocket that receives `LiveEvent`s. The Worker forwards upgrade requests here. */
  override async fetch(request: Request): Promise<Response> {
    if (request.headers.get("Upgrade")?.toLowerCase() !== "websocket") {
      return new Response("Expected a WebSocket upgrade", { status: 426 });
    }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
    this.ctx.acceptWebSocket(server);
    server.send(this.held.greeting());
    return new Response(null, { status: 101, webSocket: client });
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (message === "ping") ws.send("pong");
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, "closing");
    } catch {
      // Already closed.
    }
  }

  override async alarm(): Promise<void> {
    await this.held.onTimer();
  }
}

// ---------------------------------------------------------------- imports

export class MailImportObject extends objectHolding(MailImport, IMPORT_HOST_CALLS) {
  readonly held: MailImport;

  constructor(ctx: DurableObjectState, env: Bindings) {
    super(ctx, env);
    const { storage } = ctx;
    this.held = new MailImport(
      {
        store: { get: (key) => storage.get(key), put: (key, value) => storage.put(key, value) },
        timer: alarmTimer(storage),
        deleteAll: () => storage.deleteAll(),
      },
      cloudflarePlatform(env),
    );
  }

  override async alarm(): Promise<void> {
    await this.held.onTimer();
  }
}
