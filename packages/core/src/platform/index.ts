// What flaremail needs from whatever runs it: storage, a job queue, sending mail, AI, the web
// inbox's files and outbound sockets. Everything else in this package reaches the
// world through a Platform, passed around as `env` (and as `c.env` in the HTTP app), never
// through a Cloudflare binding or a server's own API.
//
// apps/worker/src/cloudflare/platform.ts builds one from a Worker's bindings. A platform for a
// server of one's own would build the same services from, say, SQLite files, a directory on disk
// and an SMTP relay, and call the entry points in engine.ts from its HTTP server, its mail
// server, its job runner and a daily timer.
//
// This file names no Cloudflare type, so it says what a service must do without saying how.

import type { LanguageModelV4 } from "@ai-sdk/provider";
import type { DomainSetupStep, EmailAddress, ProxyHostnameCheck, SetupStatus } from "@flaremail/api";
import type { BatchItem, BatchResponse } from "drizzle-orm/batch";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { DomainRow } from "../directory/directory";
import type * as directorySchema from "../directory/schema";
import type { ImportHostCalls, MailImport } from "../import/job";
import type { Mailbox, MailboxHostCalls } from "../mailbox/mailbox";
import type { EventsMessage } from "../queues/events";

export interface Platform {
  /** Settings the host gives the deployment: Worker variables on Cloudflare, environment variables on a server. */
  vars: HostVars;
  /**
   * Names of the settings the platform keeps for itself in the directory's settings table. They
   * are read with flaremail's own, into Config.host (config.ts).
   */
  hostSettings: readonly string[];
  /** The directory: domains, addresses, mailboxes, people, credentials and settings. */
  db: Db;
  /** Raw messages, under mailboxes/<mailbox_id>/<object_id>, and mailboxes' pictures, under pictures/<mailbox_id>/<picture_id>. */
  files: FileStore;
  /** Background work: webhook deliveries, mailbox purges, AI indexing (queues/events.ts). */
  jobs: JobQueue<EventsMessage>;
  /** One object per mailbox: its folders, message index and search index. */
  mailboxes: Mailboxes;
  /** One object per IMAP import, which runs the import in steps. */
  imports: Objects<ImportHandle>;
  /** Signing people in to the web inbox. */
  signIn: SignIn;
  /** Sending mail. */
  mail: MailSender;
  /** Receiving mail: what the server that receives it writes into each message. */
  inbound: InboundMail;
  /** Getting a domain's mail to arrive here, and its sent mail to be accepted. */
  domains: DomainServices;
  /** Pointing the mail server's name, such as mail.example.com, at the proxy for mail apps. */
  proxyDns: ProxyDns;
  /** AI models, or null when the deployment has none (as under `wrangler dev --local`). */
  ai: AiModels | null;
  /** Vector indexes, for search by meaning. */
  vectors: VectorStore;
  /** The built web inbox (apps/web/dist): its pages, the API reference and the proxy's source. */
  assets: Assets;
  /** Outbound TCP connections, for IMAP imports and testing the proxy. */
  sockets: Sockets;
  /** Limits AI agents' tool calls at /mcp, per agent key; null for no limit. */
  toolCallLimit: RateLimiter | null;
  /** The address of the client that sent a request, or null when the host does not say. */
  clientAddress(request: Request): string | null;
  /**
   * The address the host serves the API at by itself, such as the Worker's workers.dev address;
   * null when there is none or it cannot tell.
   */
  apiUrl(): Promise<string | null>;
  /** What GET /v1/setup says about the host. */
  hostStatus(): Promise<HostStatus>;
}

export type HostStatus = Pick<SetupStatus, "access" | "cloudflare_api" | "raw_send_mode">;

/**
 * Settings the host gives the deployment. They take precedence over what setup stored in the
 * directory's settings table (config.ts).
 */
export interface HostVars {
  /** The web inbox's hostname, such as webmail.example.com. */
  WEB_HOSTNAME?: string;
  /** The address that may create the owner account at first sign-in, for a deployment set up by hand. */
  OWNER_EMAIL?: string;
}

// ---------------------------------------------------------------- the directory

/**
 * The directory database: SQLite through Drizzle, reached asynchronously, that runs a batch of
 * statements as one transaction. D1 is one; libSQL, on a file or a server, is another.
 */
export type Db = BaseSQLiteDatabase<"async", any, typeof directorySchema> & {
  batch<U extends BatchItem<"sqlite">, T extends Readonly<[U, ...U[]]>>(batch: T): Promise<BatchResponse<T>>;
};

// ---------------------------------------------------------------- files

export interface FileStore {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** A file, or the part of it that `range` asks for; null when there is no such file. */
  get(key: string, range?: ByteRange): Promise<StoredFile | null>;
  /** Deletes files; any number at once. A key with no file is ignored. */
  delete(keys: string | string[]): Promise<void>;
  /** A page of the files whose keys start with `prefix`, in key order. */
  list(opts: { prefix: string; cursor?: string; limit?: number }): Promise<FileList>;
}

export interface ByteRange {
  offset: number;
  length: number;
}

export interface StoredFile {
  /** The whole file's size, also when a range was read. */
  size: number;
  /** The bytes read, which can be read once, as a stream or with arrayBuffer(). */
  body: ReadableStream<Uint8Array>;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface FileList {
  files: { key: string; uploaded: Date }[];
  /** Where the next page starts; undefined after the last page. */
  cursor?: string;
}

// ---------------------------------------------------------------- jobs

export interface JobQueue<T> {
  /** Queues a job, to run after `delaySeconds` if given. */
  send(job: T, opts?: { delaySeconds?: number }): Promise<void>;
  sendBatch(jobs: T[]): Promise<void>;
}

/** A job as the queue hands it to its consumer (engine.ts, handleJobs). */
export interface JobMessage<T> {
  readonly body: T;
  /** How many times it has been tried, this time included. */
  readonly attempts: number;
  /** Done: the queue forgets it. */
  ack(): void;
  /** Not done: the queue hands it over again later. */
  retry(opts?: { delaySeconds?: number }): void;
}

// ---------------------------------------------------------------- objects

/**
 * Objects reached by ID, such as one per mailbox. An object is made on first use, and keeps what
 * it stores until it deletes it. There is never more than one per ID, on one thread: a call can
 * start while another awaits something, as cancel() does during a run of an import, but not in
 * between.
 */
export interface Objects<T> {
  get(id: string): T;
}

/**
 * An object's methods as a caller reaches them: each answers asynchronously, with a copy of the
 * data rather than the data itself, as the object may run in another process.
 */
export type Remote<T> = {
  [K in keyof T as T[K] extends (...args: never[]) => unknown ? K : never]: T[K] extends (...args: infer A) => infer R
    ? (...args: A) => Promise<Awaited<R>>
    : never;
};

/** What callers reach of a mailbox: all but what its host calls. */
export type MailboxHandle = Remote<Omit<Mailbox, MailboxHostCalls>>;

/** What callers reach of an import: all but what its host calls. */
export type ImportHandle = Remote<Omit<MailImport, ImportHostCalls>>;

export interface Mailboxes extends Objects<MailboxHandle> {
  /**
   * Opens the web inbox's live updates of a mailbox: a WebSocket upgrade request, the very object
   * the app was given, already allowed. Answers with the upgrade, or, on a server that upgrades
   * connections outside its responses, does that and answers with anything.
   */
  live(id: string, request: Request): Promise<Response>;
}

/** An object that a host keeps, one per ID, and gives what it runs on: a MailboxHost or an ImportHost. */
export interface HostedObject {
  /** Called when the object's timer goes off. */
  onTimer(): Promise<void>;
}

/** One timer an object sets for itself. When it goes off, the host calls the object's onTimer(), again later if that throws. */
export interface Timer {
  /** When it goes off, in milliseconds, or null when it is not set. */
  get(): Promise<number | null>;
  /** Sets it, in place of an earlier time. */
  set(at: number): Promise<void>;
  clear(): Promise<void>;
}

/**
 * What one mailbox's object (mailbox/mailbox.ts) runs on. The host makes one object per mailbox
 * at a time, applies the migrations in migrations/mailbox that its database lacks, and calls
 * start() before anything else.
 */
export interface MailboxHost {
  /** The mailbox's own SQLite database, with FTS5, which nothing else opens. Its calls are synchronous. */
  db: BaseSQLiteDatabase<"sync", any>;
  /** Runs a change to the database as one transaction: all of it, or none when it throws. */
  transaction<T>(change: () => T): T;
  /** A query's rows, read one at a time rather than all held at once. */
  rows<T extends Record<string, string | number | null>>(query: string): Iterable<T>;
  timer: Timer;
  /** The open live updates of the mailbox (Mailboxes.live). */
  live: LiveSockets;
  /** Deletes everything the object stores. */
  deleteAll(): Promise<void>;
}

/** The WebSockets of the web inboxes that show a mailbox. The host opens each with Mailbox.greeting(), and answers "ping" with "pong". */
export interface LiveSockets {
  count(): number;
  /** Sends text to every one of them. */
  send(text: string): void;
  close(reason: string): void;
}

/** What one import's object (import/job.ts) runs on. */
export interface ImportHost {
  /** Keeps values by key. */
  store: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
  };
  timer: Timer;
  /** Deletes everything the object stores. */
  deleteAll(): Promise<void>;
}

// ---------------------------------------------------------------- signing in

export interface SignIn {
  /** The address of the person signed in, in lower case, from a request to the web hostname. Throws a 401 ApiError when no one is. */
  identify(request: Request): Promise<{ email: string }>;
  /** The headers of a request that say who is signed in, for a call to the API on their behalf. */
  credential(request: Request): Record<string, string>;
  /** Called after people were added to flaremail or removed, for a sign-in that keeps a list of its own. Logs a failure rather than throwing. */
  peopleChanged(): Promise<void>;
}

// ---------------------------------------------------------------- domains

export interface DomainServices {
  /** Whether setUp() can work: the platform has what it needs to change the domain's DNS and mail settings. */
  automatic(): Promise<boolean>;
  /** Sets a domain up, and reports each step. A step that fails is reported, not thrown. */
  setUp(domain: DomainRow): Promise<DomainOutcome>;
  /** The steps for the owner to do by hand instead. */
  manualSteps(domain: DomainRow): DomainOutcome;
  /** Stops a removed domain's mail from coming here. */
  tearDown(domain: DomainRow): Promise<void>;
  /** Gets a new address's mail to arrive here. Returns the route's ID, for removeRoute(), or null when the address needs none of its own. */
  addRoute(domain: DomainRow, address: string): Promise<string | null>;
  removeRoute(domain: DomainRow, routeId: string): Promise<void>;
}

/** What the directory keeps about a domain's setup. The IDs are the platform's own, null where it has none. */
export interface DomainOutcome {
  zone_id: string | null;
  zone_name: string | null;
  status: DomainRow["status"];
  setup: DomainSetupStep[];
  warnings: string[];
  sending_subdomain_id: string | null;
}

/** The server the proxy for mail apps runs on. */
export interface ProxyServer {
  hostname: string;
  ipv4: string;
  ipv6: string | null;
}

export interface ProxyDns {
  /** Whether a name can point at the server, and what that replaces. */
  check(hostname: string, ipv4: string | null, ipv6: string | null): Promise<ProxyHostnameCheck>;
  /** Points the name at the server, and removes what an earlier call made for `previous`, another name. Throws a 400 ApiError when it cannot. */
  point(server: ProxyServer, previous: string | null): Promise<void>;
}

// ---------------------------------------------------------------- mail

export interface MailSender {
  /**
   * Sends a message that the sender writes from its fields. Throws an ApiError that says why
   * when it is refused (lib/errors.ts).
   */
  send(message: OutgoingMessage): Promise<{
    /** What the sender calls the message, which its delivery reports name (DeliveryReport). */
    providerId: string;
    /** The Message-ID the sender wrote, if it wrote its own. */
    messageId: string | null;
  }>;
  /**
   * Sends a message written in full, as it is, to `recipients`. Throws, as send() does, only
   * when no recipient got it.
   */
  sendMime(message: { from: string; recipients: string[]; mime: Uint8Array }): Promise<SentMime>;
}

export interface OutgoingMessage {
  from: EmailAddress;
  to: EmailAddress[];
  cc: EmailAddress[];
  bcc: EmailAddress[];
  replyTo: EmailAddress | null;
  subject: string;
  text?: string;
  html?: string;
  /** Extra header fields, such as In-Reply-To and References. */
  headers: Record<string, string>;
  attachments: OutgoingAttachment[];
}

export interface OutgoingAttachment {
  filename: string;
  contentType: string;
  content: Uint8Array;
  disposition?: "attachment" | "inline";
  contentId?: string;
}

export interface SentMime {
  /** The sender's IDs for the message, one per call it made. */
  ids: string[];
  /** Recipients left out because they are on the sender's suppression list. */
  dropped: string[];
  /** Recipients the sender refused, with why. */
  failed: { address: string; detail: string }[];
}

/** One message arriving for one recipient. */
export interface IncomingEmail {
  /** The envelope sender and recipient. */
  from: string;
  to: string;
  /** The message as it arrived. It can be read once. */
  raw: ReadableStream<Uint8Array>;
  /** Refuses the message, with a reason the sending server is told. */
  reject(reason: string): void;
}

export interface InboundMail {
  /**
   * The authserv-id of the Authentication-Results field that the receiving server writes at the
   * top of each message. flaremail trusts that one field alone (mail/auth-results.ts).
   */
  authServId: string;
}

/** What the sender later reported about a message it sent to one recipient. */
export interface DeliveryReport {
  /** The ID that send() or sendMime() returned for the message. */
  providerId: string;
  /** The address the message was sent from, and the recipient. */
  sender: string;
  recipient: string;
  status: "delivered" | "deferred" | "bounced" | "failed" | "rejected" | "complained";
  /** The receiving server's answer or the reason, when known. */
  detail: string | null;
}

// ---------------------------------------------------------------- AI

export interface AiModels {
  /**
   * Runs a model, named as in ai/models.ts, on an input in the shape that model takes, and
   * returns its output as the model gives it. ai/run.ts reads it and handles every failure.
   */
  run(model: string, input: unknown, options?: Record<string, unknown>): Promise<unknown>;
  /** A chat model as the AI SDK uses it, for Ask your inbox. */
  languageModel(model: string): LanguageModelV4;
}

export interface VectorStore {
  /** Checks that indexes can be made, before a setting turns search by meaning on. Throws an ApiError that says what is missing. */
  check(): Promise<void>;
  /** Makes an index for a mailbox, with a name of its own, and returns the name. */
  createIndex(mailboxId: string, dimensions: number): Promise<string>;
  /** Deletes an index. One already gone counts as deleted. */
  deleteIndex(name: string): Promise<void>;
  /** Adds vectors, or replaces those with the same IDs. They may become searchable only later. */
  upsert(name: string, vectors: { id: string; values: Float32Array | number[] }[]): Promise<void>;
  /** Deletes vectors by ID. IDs the index does not have are ignored. */
  delete(name: string, ids: string[]): Promise<void>;
  /** The `topK` vectors nearest to `vector`, best first, with their cosine similarity. */
  query(name: string, vector: Float32Array | number[], topK: number, signal?: AbortSignal): Promise<{ id: string; score: number }[]>;
  /** Whether an error that a call threw says the index is gone: never made, or deleted. */
  isMissingIndex(err: unknown): boolean;
}

// ---------------------------------------------------------------- the web inbox's files

export interface Assets {
  /**
   * The built file a request asks for. A path with no file gets the inbox's page (index.html),
   * as a single-page app's server does, and a request with the file's ETag gets 304.
   */
  fetch(request: Request): Promise<Response>;
}

// ---------------------------------------------------------------- sockets

export interface ServerAddress {
  host: string;
  port: number;
  security: "tls" | "starttls";
}

/** A byte stream to a server. */
export interface Transport {
  /** The next bytes from the server, or null when it has closed the connection. */
  read(): Promise<Uint8Array | null>;
  write(bytes: Uint8Array): Promise<void>;
  /** Upgrades the connection to TLS, for STARTTLS. */
  startTls?(): Transport;
  close(): Promise<void>;
}

export interface Sockets {
  /** Opens a connection, with TLS from the start or after STARTTLS. The certificate is checked against `host`. */
  dial(server: ServerAddress): Transport;
  /** Whether a plain TCP connection to the port opens within `timeoutMs`. */
  reachable(host: string, port: number, timeoutMs: number): Promise<boolean>;
}

// ---------------------------------------------------------------- rate limits

export interface RateLimiter {
  /** Counts one call under `key`. False when the key has used up its limit for now. */
  limit(key: string): Promise<boolean>;
}
