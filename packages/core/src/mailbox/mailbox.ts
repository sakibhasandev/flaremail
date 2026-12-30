// The Mailbox object: one per mailbox, reached by mailbox ID (Platform.mailboxes).
//
// It holds the mailbox's folders, the message index (UIDs, flags, headers,
// MIME structure), the full-text search index, records of sent messages, and
// the open WebSockets that receive change notifications. Message bodies are
// in Platform.files; rows here point at them by key.
//
// Each mailbox has one object at a time, and every change happens inside one
// synchronous transaction, so UIDs and the change counter (modseq) only ever
// increase. Its tables are in schema.ts and search.ts. What it runs on, a
// MailboxHost, applies the migrations it lacks before it starts: on Cloudflare
// a Durable Object (apps/worker/src/cloudflare/objects.ts).
//
// This class is what callers can ask of a mailbox. The work is in the parts it is made of, one
// file each, where every method is described. They share a MailboxStore, and a part that needs
// another is given it here.

import { count } from "drizzle-orm";
import type {
  AppendResult,
  AssistantConversation,
  AssistantConversationDetail,
  AssistantMessage,
  BatchRequest,
  BatchResult,
  Contact,
  FilterActions,
  FilterConditions,
  FilterRule,
  Folder,
  FolderUids,
  MailboxUsage,
  MessageChanges,
  MessageIndexEntry,
  MessageSummary,
  OutboundMessage,
  Page,
  SearchIndexStatus,
  SenderAction,
  SenderRule,
  SendResult,
  UpdateFilterRequest,
} from "@flaremail/api";
import type { HostedObject, MailboxHost, Platform } from "../platform";
import { AiAnswers } from "./ai-answers";
import { Arrivals } from "./arrivals";
import { AssistantHistory } from "./assistant";
import { Changes } from "./changes";
import { ContactBook } from "./contacts";
import { Drafts } from "./drafts";
import { FilterRules } from "./filter-rules";
import { Folders } from "./folders";
import { Imports } from "./imports";
import { MessageLists } from "./lists";
import { MessageIndex } from "./message-index";
import { Outbound } from "./outbound";
import { Removals } from "./removals";
import { messages } from "./schema";
import { SearchIndexFeed } from "./search-index";
import { Searches } from "./searches";
import { SenderRules } from "./sender-rules";
import { SpamExamples, type SpamLabel } from "./spam-examples";
import { DAY, MailboxStore } from "./store";
import type {
  AfterSendInput,
  AiAnswerContent,
  AiAnswerKind,
  AiSourceMessage,
  AppendInput,
  ArrivalCheckInput,
  ArrivalQuestions,
  BatchOptions,
  BeginSendInput,
  BeginSendResult,
  DeliverInput,
  DeliverResult,
  DeliveryEventInput,
  DeliveryEventResult,
  FetchOptions,
  FolderRef,
  ImportCandidate,
  ImportItem,
  ImportItemResult,
  ListOptions,
  MessageUpdate,
  PendingSpamExample,
  SearchIndexWork,
  SearchOptions,
  SenderChecks,
  StoredMessage,
} from "./types";
import { MessageWriter } from "./writer";

/** The methods that the mailbox's host calls, not its callers. */
export const MAILBOX_HOST_CALLS = ["start", "greeting", "onTimer"] as const;

export type MailboxHostCalls = (typeof MAILBOX_HOST_CALLS)[number];

export class Mailbox implements HostedObject {
  private readonly store: MailboxStore;
  private readonly folders: Folders;
  private readonly people: ContactBook;
  private readonly senders: SenderRules;
  private readonly examples: SpamExamples;
  private readonly meaning: SearchIndexFeed;
  private readonly answers: AiAnswers;
  private readonly assistant: AssistantHistory;
  private readonly removals: Removals;
  private readonly index: MessageIndex;
  private readonly changes: Changes;
  private readonly filters: FilterRules;
  private readonly arrivals: Arrivals;
  private readonly imports: Imports;
  private readonly lists: MessageLists;
  private readonly searches: Searches;
  private readonly drafts: Drafts;
  private readonly outbound: Outbound;

  constructor(
    private readonly host: MailboxHost,
    env: Pick<Platform, "files" | "jobs">,
  ) {
    const store = new MailboxStore(host);
    this.store = store;
    this.folders = new Folders(store);
    this.people = new ContactBook(store);
    this.senders = new SenderRules(store);
    this.examples = new SpamExamples(store, env.jobs);
    this.meaning = new SearchIndexFeed(store, this.folders, env.jobs);
    this.answers = new AiAnswers(store, this.folders);
    this.assistant = new AssistantHistory(store);
    this.removals = new Removals(store, this.answers, this.meaning, env.files);
    this.index = new MessageIndex(store, this.folders, this.removals);
    this.changes = new Changes(store, this.folders, this.index, this.removals, this.examples, this.meaning);
    this.filters = new FilterRules(store, this.folders, this.changes);
    const writer = new MessageWriter(store, this.people);
    this.arrivals = new Arrivals(store, this.folders, this.senders, this.filters, writer, this.meaning);
    this.imports = new Imports(store, this.folders, writer, this.meaning);
    this.lists = new MessageLists(store, this.folders);
    this.searches = new Searches(store, this.folders);
    this.drafts = new Drafts(store, this.folders, this.changes);
    this.outbound = new Outbound(store, this.arrivals);
  }

  // ---------------------------------------------------------------- what the host calls

  /** Gets the mailbox ready, once its database has every migration. The host calls it before anything else. */
  async start(): Promise<void> {
    this.folders.seed();
    if ((await this.host.timer.get()) === null) await this.host.timer.set(Date.now() + DAY);
  }

  greeting(): string {
    return this.store.greeting();
  }

  /** The day's maintenance. */
  async onTimer(): Promise<void> {
    const now = Date.now();
    this.store.transaction(() => {
      this.removals.prune(now);
      this.arrivals.prune(now);
      this.answers.prune(now);
      this.assistant.prune(now);
    });
    // In case a search index job was lost.
    if (this.meaning.isPending()) await this.meaning.queue();
    await this.host.timer.set(now + DAY);
  }

  // ---------------------------------------------------------------- the mailbox itself

  usage(): MailboxUsage {
    return {
      storage_bytes: this.store.metaNumber("storage_bytes"),
      message_count: this.store.db.select({ n: count() }).from(messages).get()!.n,
      sends_today: this.outbound.sendsToday(),
      modseq: this.store.metaNumber("modseq"),
    };
  }

  referencedKeys(keys: string[]): string[] {
    return this.removals.referencedKeys(keys);
  }

  /** Deletes everything this object stores. The messages' files are deleted apart (queues/events.ts). */
  async destroy(): Promise<void> {
    this.host.live.close("mailbox deleted");
    await this.host.timer.clear();
    await this.host.deleteAll();
  }

  // ---------------------------------------------------------------- folders

  listFolders(): Folder[] {
    return this.folders.list();
  }

  getFolder(ref: FolderRef): Folder {
    return this.folders.get(ref);
  }

  createFolder(name: string): Folder {
    return this.folders.create(name);
  }

  updateFolder(ref: FolderRef, update: { name?: string; subscribed?: boolean }): Folder {
    return this.folders.update(ref, update);
  }

  deleteFolder(ref: FolderRef): Promise<void> {
    return this.changes.deleteFolder(ref);
  }

  emptyFolder(ref: FolderRef): Promise<number> {
    return this.changes.emptyFolder(ref);
  }

  // ---------------------------------------------------------------- mail coming in

  arrivalQuestions(input: ArrivalCheckInput): ArrivalQuestions {
    return this.arrivals.questions(input);
  }

  deliver(input: DeliverInput): Promise<DeliverResult> {
    return this.arrivals.deliver(input);
  }

  append(input: AppendInput): Promise<AppendResult> {
    return this.arrivals.append(input);
  }

  importExisting(candidates: ImportCandidate[]): boolean[] {
    return this.imports.existing(candidates);
  }

  importMessages(items: ImportItem[], quotaBytes: number | null): Promise<ImportItemResult[]> {
    return this.imports.add(items, quotaBytes);
  }

  // ---------------------------------------------------------------- reading

  listMessages(opts: ListOptions): Page<MessageSummary> {
    return this.lists.list(opts);
  }

  search(opts: SearchOptions): Page<MessageSummary> {
    return this.searches.run(opts);
  }

  getMessage(id: string): StoredMessage | null {
    return this.index.get(id);
  }

  senderChecks(ids: string[], authServId: string): SenderChecks[] {
    return this.index.senderChecks(ids, authServId);
  }

  folderUids(ref: FolderRef, removedSince?: number): FolderUids {
    return this.index.folderUids(ref, removedSince);
  }

  fetchByUids(opts: FetchOptions): Page<MessageIndexEntry> {
    return this.index.fetchByUids(opts);
  }

  changesSince(since: number, limit?: number): MessageChanges {
    return this.index.changesSince(since, limit);
  }

  // ---------------------------------------------------------------- changing messages

  batch(req: BatchRequest, opts?: BatchOptions): Promise<BatchResult> {
    return this.changes.batch(req, opts);
  }

  updateMessage(id: string, update: MessageUpdate, opts?: BatchOptions): Promise<MessageSummary> {
    return this.changes.update(id, update, opts);
  }

  deleteMessage(id: string): Promise<void> {
    return this.changes.delete(id);
  }

  deleteDraft(id: string): Promise<boolean> {
    return this.drafts.delete(id);
  }

  // ---------------------------------------------------------------- sending

  beginSend(input: BeginSendInput): BeginSendResult {
    return this.outbound.begin(input);
  }

  completeSend(outboundId: number, result: SendResult, failed?: { address: string; detail: string }[]): void {
    this.outbound.complete(outboundId, result, failed);
  }

  failSend(outboundId: number, recipientCount: number): void {
    this.outbound.fail(outboundId, recipientCount);
  }

  afterSend(input: AfterSendInput): Promise<void> {
    return this.drafts.afterSend(input);
  }

  applyDeliveryEvent(input: DeliveryEventInput): DeliveryEventResult {
    return this.outbound.applyEvent(input);
  }

  listOutbound(opts: { limit?: number; cursor?: string }): Page<OutboundMessage> {
    return this.outbound.list(opts);
  }

  // ---------------------------------------------------------------- contacts and sender lists

  contacts(opts: { q?: string; limit: number; exclude?: string[] }): Contact[] {
    return this.people.suggest(opts);
  }

  listSenderRules(): SenderRule[] {
    return this.senders.list();
  }

  putSenderRule(pattern: string, action: SenderAction): SenderRule {
    return this.senders.put(pattern, action);
  }

  deleteSenderRule(pattern: string): boolean {
    return this.senders.delete(pattern);
  }

  // ---------------------------------------------------------------- filters

  listFilters(): FilterRule[] {
    return this.filters.list();
  }

  createFilter(conditions: FilterConditions, actions: FilterActions): FilterRule {
    return this.filters.create(conditions, actions);
  }

  updateFilter(id: string, change: UpdateFilterRequest): FilterRule {
    return this.filters.update(id, change);
  }

  deleteFilter(id: string): boolean {
    return this.filters.delete(id);
  }

  filterMatches(conditions: FilterConditions): number {
    return this.filters.matches(conditions);
  }

  applyFilter(id: string): Promise<number> {
    return this.filters.apply(id);
  }

  // ---------------------------------------------------------------- AI features: spam examples

  pendingSpamExamples(limit: number): PendingSpamExample[] {
    return this.examples.pending(limit);
  }

  saveSpamExampleVectors(model: string, vectors: { message_id: string; vector: Float32Array }[]): number {
    return this.examples.saveVectors(model, vectors);
  }

  spamExampleCounts(): Record<SpamLabel, { total: number; embedded: number }> {
    return this.examples.counts();
  }

  clearSpamExamples(): void {
    this.examples.clear();
  }

  // ---------------------------------------------------------------- AI features: search by meaning

  startSearchIndex(mailboxId: string, index?: string): Promise<void> {
    return this.meaning.start(mailboxId, index);
  }

  stopSearchIndex(): void {
    this.meaning.stop();
  }

  searchIndexWork(limit: number, deleteLimit: number): SearchIndexWork | null {
    return this.meaning.work(limit, deleteLimit);
  }

  searchIndexDone(done: { index?: string; upto: number; embedded: string[]; deleted: string[] }): boolean {
    return this.meaning.done(done);
  }

  searchIndexStatus(): SearchIndexStatus {
    return this.meaning.status();
  }

  // ---------------------------------------------------------------- AI features: summaries and writing help

  countAiRun(limit: number): boolean {
    return this.answers.countRun(limit);
  }

  aiThread(threadId: string, limit: number): AiSourceMessage[] {
    return this.answers.thread(threadId, limit);
  }

  aiThreadCovers(threadId: string, limit: number): string {
    return this.answers.threadCovers(threadId, limit);
  }

  aiMessage(id: string, earlier: number): AiSourceMessage[] {
    return this.answers.message(id, earlier);
  }

  aiAnswer(kind: AiAnswerKind, key: string, covers: string): { content: AiAnswerContent; created_at: number } | null {
    return this.answers.get(kind, key, covers);
  }

  saveAiAnswer(kind: AiAnswerKind, key: string, covers: string, content: AiAnswerContent): number {
    return this.answers.save(kind, key, covers, content);
  }

  clearAiAnswers(kinds: AiAnswerKind[]): void {
    this.answers.clear(kinds);
  }

  // ---------------------------------------------------------------- AI features: Ask your inbox

  assistantConversations(userId: string): AssistantConversation[] {
    return this.assistant.conversations(userId);
  }

  assistantConversation(userId: string, id: string): AssistantConversationDetail | null {
    return this.assistant.conversation(userId, id);
  }

  assistantAsk(userId: string, conversationId: string, question: AssistantMessage, history: number): AssistantMessage[] {
    return this.assistant.ask(userId, conversationId, question, history);
  }

  assistantAnswer(userId: string, conversationId: string, answer: AssistantMessage): void {
    this.assistant.answer(userId, conversationId, answer);
  }

  deleteAssistantConversation(userId: string, id: string): boolean {
    return this.assistant.delete(userId, id);
  }

  clearAssistant(userIds?: string[]): void {
    this.assistant.clear(userIds);
  }
}
