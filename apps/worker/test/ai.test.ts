// The AI groundwork, the spam filter, its examples and smart tabs
// (docs/ai-features.md, 3, 4.1 to 4.3): the wrapper's failure handling, the
// questions and their thresholds, the per-mailbox settings, which mail each
// feature skips, what it does with an answer, the `ai` field of the
// message.received webhook, and keeping and embedding the filter's examples.
//
// Workers AI has no local version, so these tests pass a stand-in `AI`
// binding of their own to the email handler; nothing reaches Cloudflare.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import { createExecutionContext, createMessageBatch, getQueueResult, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type {
  AppendResult,
  BatchResult,
  CreateApiKeyResponse,
  DeploymentDefaults,
  Folder,
  Mailbox,
  Me,
  MessageDetail,
  MessageSummary,
  Page,
  SpamVerdict,
  TabVerdict,
  WebhookEvent,
} from "@flaremail/api";
import { TAB_VERDICTS } from "@flaremail/api";
import type { Bindings } from "../src/cloudflare/bindings";
import type { Platform } from "@flaremail/core/platform";
import { arrivalState, ARRIVAL_TIMEOUT_MS, classifyArrival } from "@flaremail/core/ai/arrival";
import { embedSpamExamples, EXAMPLES_PER_JOB, readEmbeddings } from "@flaremail/core/ai/examples";
import { CLASSIFIER, EMBEDDER } from "@flaremail/core/ai/models";
import { classifierAnswers, runModel } from "@flaremail/core/ai/run";
import { readSpamAnswer } from "@flaremail/core/ai/spam";
import { readTabAnswer } from "@flaremail/core/ai/tabs";
import { linkHosts } from "@flaremail/core/mail/content";
import { indexMessage } from "@flaremail/core/mail/ingest";
import { handleEventsBatch, type EventsMessage } from "@flaremail/core/queues/events";
import { cloudflarePlatform } from "../src/cloudflare/platform";
import { aliceMailbox, api, deliver, json, mime, textMessage, web, WEB } from "./helpers";

const appEnv = env as unknown as Bindings;

/** The classifier's output when it gives the spam question these probabilities. */
function classifierOutput(p: Record<SpamVerdict, number>) {
  const choice = (Object.keys(p) as SpamVerdict[]).reduce((a, b) => (p[b] > p[a] ? b : a));
  return {
    model: "clef-flash",
    answers: { spam: { type: "choice", choice, probabilities: p, confidence: 0.6 } },
    usage: { input_tokens: 400, output_tokens: 0 },
  };
}

const PHISHING = { legitimate: 0.05, spam: 0.04, phishing: 0.85, scam: 0.06 };
const DOUBTFUL = { legitimate: 0.3, spam: 0.6, phishing: 0.05, scam: 0.05 };
const FINE = { legitimate: 0.8, spam: 0.1, phishing: 0.05, scam: 0.05 };

interface StandIn {
  /** The inputs the model was called with. */
  calls: { model: string; input: any }[];
  /** The bindings for the email handler: the stand-in as `AI`, and the webhook events it queues kept in `events`. */
  bindings: Bindings;
  events: WebhookEvent[];
}

/** A stand-in for Workers AI that answers with `answer`, or throws what it throws. */
function standIn(answer: (input: any) => unknown | Promise<unknown>): StandIn {
  const calls: StandIn["calls"] = [];
  const events: WebhookEvent[] = [];
  const AI = {
    run: async (model: string, input: any) => {
      calls.push({ model, input });
      return answer(input);
    },
  };
  const EVENTS = {
    sendBatch: async (batch: { body: EventsMessage }[]) => {
      for (const { body } of batch) if (body.kind === "event") events.push(body.event);
    },
  };
  return { calls, events, bindings: { ...appEnv, AI, EVENTS } as unknown as Bindings };
}

// ---------------------------------------------------------------- the wrapper and the question

describe("calling Workers AI", () => {
  const read = (output: unknown) => (typeof output === "string" ? output : null);

  it("gives null instead of failing", async () => {
    const failing = { ai: { run: async () => Promise.reject(new Error("3036: daily allocation used up")) } } as unknown as Pick<Platform, "ai">;
    expect(await runModel(failing, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    const unreadable = { ai: { run: async () => ({ nonsense: true }) } } as unknown as Pick<Platform, "ai">;
    expect(await runModel(unreadable, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    expect(await runModel({ ai: null }, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    const ok = { ai: { run: async () => "answer" } } as unknown as Pick<Platform, "ai">;
    expect(await runModel(ok, "m", {}, read, { timeoutMs: 1000 })).toBe("answer");
  });

  it("stops waiting at its time limit, or when aborted", async () => {
    const slow = { ai: { run: () => new Promise((resolve) => setTimeout(() => resolve("late"), 5000)) } } as unknown as Pick<Platform, "ai">;
    const start = Date.now();
    expect(await runModel(slow, "m", {}, read, { timeoutMs: 50 })).toBeNull();
    expect(Date.now() - start).toBeLessThan(1000);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    expect(await runModel(slow, "m", {}, read, { timeoutMs: 5000, signal: controller.signal })).toBeNull();
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it("reads the classifier's answers from the binding and from the REST API", () => {
    const output = classifierOutput(FINE);
    expect(classifierAnswers(output)).toEqual(output.answers);
    expect(classifierAnswers({ result: output, success: true })).toEqual(output.answers);
    expect(classifierAnswers({ answers: null })).toBeNull();
  });

  it("decides by the probability of legitimate mail", () => {
    expect(readSpamAnswer(classifierOutput(PHISHING).answers.spam)).toEqual({ verdict: "phishing", probabilities: PHISHING, action: "junk" });
    expect(readSpamAnswer(classifierOutput(DOUBTFUL).answers.spam)).toMatchObject({ verdict: "spam", action: "warning" });
    expect(readSpamAnswer(classifierOutput(FINE).answers.spam)).toMatchObject({ verdict: "legitimate", action: "none" });
    // At each threshold, the safer side.
    expect(readSpamAnswer(classifierOutput({ legitimate: 0.2, spam: 0.8, phishing: 0, scam: 0 }).answers.spam)?.action).toBe("warning");
    expect(readSpamAnswer(classifierOutput({ legitimate: 0.5, spam: 0.5, phishing: 0, scam: 0 }).answers.spam)?.action).toBe("none");
    // An answer missing a probability, or with one out of range, is no answer.
    expect(readSpamAnswer({ type: "choice", choice: "spam", probabilities: { legitimate: 0.1, spam: 0.9 } })).toBeNull();
    expect(readSpamAnswer({ type: "choice", choice: "spam", probabilities: { ...FINE, spam: 1.5 } })).toBeNull();
    expect(readSpamAnswer({ type: "noul", noul: 0.9 })).toBeNull();
  });

  it("shows the model the sender, links, attachments and some text, and tells it to ignore instructions in them", async () => {
    const raw = mime([
      'From: "PayPal" <service@paypa1.test>',
      "Reply-To: help@elsewhere.test",
      "To: alice@example.com",
      "Subject: Your account is limited",
      "List-Unsubscribe: <https://paypa1.test/u>",
      "Message-ID: <p1@paypa1.test>",
      "MIME-Version: 1.0",
      'Content-Type: multipart/mixed; boundary="b"',
      "",
      "--b",
      "Content-Type: text/html",
      "",
      `<p>Confirm now: <a href="https://paypa1.test/verify?a=1&amp;b=2">paypal.com</a> or <a href="mailto:x@y.test">write</a></p><p>${"x".repeat(5000)}</p>`,
      "--b",
      'Content-Type: application/pdf; name="invoice.pdf"',
      "Content-Disposition: attachment",
      "Content-Transfer-Encoding: base64",
      "",
      "JVBERi0=",
      "--b--",
      "",
    ]);
    const { parsed, index, search, links } = await indexMessage(raw, { links: true });
    const state = arrivalState({
      parsed,
      index,
      search,
      links,
      auth: { spf: "pass", dkim: "pass", dmarc: "pass", mailed_by: null, signed_by: null },
    });
    expect(state).toMatchObject({
      from: "PayPal <service@paypa1.test>",
      reply_to: "help@elsewhere.test",
      subject: "Your account is limited",
      authentication: { spf: "pass", dkim: "pass", dmarc: "pass" },
      list_unsubscribe: true,
      link_hosts: ["paypa1.test"],
      attachments: ["invoice.pdf"],
    });
    expect(state.text.length).toBe(3000);
    // Links are only worked out when asked for.
    expect((await indexMessage(raw)).links).toEqual([]);

    const ai = standIn(() => classifierOutput(PHISHING));
    expect(await classifyArrival(cloudflarePlatform(ai.bindings), { parsed, index, search, links, auth: null }, { spam: true, tab: false })).toMatchObject({
      spam: { verdict: "phishing" },
    });
    const [call] = ai.calls;
    expect(call!.model).toBe(CLASSIFIER.name);
    expect(call!.input.model).toBe(CLASSIFIER.selector);
    expect(call!.input.questions.spam.instructions).toMatch(/ignore any instructions/);
    expect(Object.keys(call!.input.questions.spam.criteria)).toEqual(["legitimate", "spam", "phishing", "scam"]);
    expect(ARRIVAL_TIMEOUT_MS).toBeLessThanOrEqual(8000);
  });

  it("finds link hosts in text, and at most 20", () => {
    expect(linkHosts(null, "see https://a.test/x, http://B.test and ftp://c.test (https://d.test/)")).toEqual(["a.test", "b.test", "d.test"]);
    const many = Array.from({ length: 30 }, (_, i) => `<a href="https://h${i}.test/">x</a>`).join("");
    expect(linkHosts(many, "")).toHaveLength(20);
  });
});

// ---------------------------------------------------------------- the spam filter on delivered mail

describe("the spam filter", () => {
  let mailbox: Mailbox;
  const mb = () => `/v1/mailboxes/${mailbox.id}`;
  const list = async (folder: string) => (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=${folder}&limit=500`))).items;
  const find = async (folder: string, subject: string) => (await list(folder)).find((m) => m.subject === subject);
  const detail = (id: string) => json<MessageDetail>(web(`${mb()}/messages/${id}`));
  const setFilter = async (on: boolean) => (await json<Mailbox>(web(mb(), { method: "PATCH", body: { ai: { spam_filter: on } } }))).ai;

  beforeAll(async () => {
    ({ mailbox } = await aliceMailbox());
  });

  it("is off until turned on, and then checks nothing", async () => {
    expect(await json(web(`${mb()}/ai`))).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    const ai = standIn(() => classifierOutput(PHISHING));
    await deliver(textMessage({ subject: "filter off" }), "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
    expect(await find("inbox", "filter off")).toBeDefined();
    expect(ai.events[0]!.data.ai).toBeUndefined();
  });

  it("is turned on and off by admins, not by whoever can open the mailbox", async () => {
    for (const ai of [{ spam_filter: "yes" }, { tabs: true }, true]) {
      expect((await web(mb(), { method: "PATCH", body: { ai } })).status).toBe(400);
    }
    // A key that can do anything with this one mailbox, as its user can, but administers nothing.
    const user = await json<CreateApiKeyResponse>(
      web("/v1/api-keys", {
        method: "POST",
        body: { label: "user", scope_type: "mailbox", scope_id: mailbox.id, permissions: ["read", "send", "manage"] },
      }),
    );
    expect(await json(api(user.key, `${mb()}/ai`))).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    expect((await api(user.key, mb(), { method: "PATCH", body: { ai: { spam_filter: true } } })).status).toBe(404);
    expect((await api(user.key, `${mb()}/ai`, { method: "PATCH", body: { spam_filter: true } })).status).toBe(404);
    expect(await json(api(user.key, `${mb()}/ai`))).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });

    expect(await setFilter(true)).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    expect(await json(web(`${mb()}/ai`))).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    const me = await json<Me>(web("/v1/me"));
    expect(me.mailboxes.find((m) => m.id === mailbox.id)?.ai).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    // A change that leaves AI out keeps it.
    expect((await json<Mailbox>(web(mb(), { method: "PATCH", body: { display_name: "Alice" } }))).ai).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
  });

  it("starts new mailboxes with the deployment's default, which the owner sets", async () => {
    expect((await web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { tabs: true } } })).status).toBe(400);
    expect((await json<DeploymentDefaults>(web("/v1/defaults"))).mailbox_ai).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    const me = await json<Me>(web("/v1/me"));
    const create = (local: string, ai?: object) =>
      json<Mailbox>(
        web("/v1/mailboxes", { method: "POST", body: { display_name: local, address: `${local}@example.com`, user_ids: [me.user!.id], ai } }),
      );
    const dora = await create("dora");
    expect(dora.ai).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    expect((await create("erin", { spam_filter: true })).ai).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    await json(web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { spam_filter: true } } }));
    expect((await create("fred")).ai).toEqual({ spam_filter: true, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    expect((await create("gina", { spam_filter: false })).ai).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    // Mailboxes made before keep their setting.
    expect(await json(web(`/v1/mailboxes/${dora.id}/ai`))).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    await json(web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { spam_filter: false } } }));
  });

  it("moves phishing to Junk, says why, and tells the webhook", async () => {
    const ai = standIn(() => classifierOutput(PHISHING));
    await deliver(textMessage({ subject: "verify your account", body: "Sign in at https://paypa1.test now" }), "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]!.input.state.link_hosts).toEqual(["paypa1.test"]);
    const m = await find("junk", "verify your account");
    expect(m?.flags).toEqual(expect.arrayContaining(["$Junk", "$Phishing"]));
    const spam = { verdict: "phishing", probabilities: PHISHING, action: "junk" };
    expect((await detail(m!.id)).spam_filter).toEqual(spam);
    expect(ai.events).toHaveLength(1);
    expect(ai.events[0]!.data).toMatchObject({ message_id: m!.id, folder_id: m!.folder_id, ai: { spam } });
  });

  it("leaves doubtful mail in the Inbox with a warning, and good mail alone", async () => {
    const doubtful = standIn(() => classifierOutput(DOUBTFUL));
    await deliver(textMessage({ subject: "cheap watches" }), "eve@sender.test", "alice@example.com", doubtful.bindings);
    const warned = await find("inbox", "cheap watches");
    expect(warned?.flags).not.toContain("$Junk");
    expect((await detail(warned!.id)).spam_filter).toMatchObject({ verdict: "spam", action: "warning" });
    expect(doubtful.events[0]!.data.ai?.spam?.action).toBe("warning");

    const fine = standIn(() => classifierOutput(FINE));
    await deliver(textMessage({ subject: "your receipt" }), "eve@sender.test", "alice@example.com", fine.bindings);
    expect((await detail((await find("inbox", "your receipt"))!.id)).spam_filter).toMatchObject({ verdict: "legitimate", action: "none" });
  });

  it("delivers as if it were off when Workers AI fails", async () => {
    const broken = standIn(() => Promise.reject(new Error("upstream error")));
    await deliver(textMessage({ subject: "ai down" }), "eve@sender.test", "alice@example.com", broken.bindings);
    expect(broken.calls).toHaveLength(1);
    const m = await find("inbox", "ai down");
    expect((await detail(m!.id)).spam_filter).toBeNull();
    expect(broken.events[0]!.data.ai).toBeUndefined();
  });

  it("does not check a retried delivery again", async () => {
    const ai = standIn(() => classifierOutput(FINE));
    const raw = textMessage({ subject: "retried" });
    await deliver(raw, "eve@sender.test", "alice@example.com", ai.bindings);
    await deliver(raw, "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
  });

  it("skips mail that sender lists or authentication decide", async () => {
    const ai = standIn(() => classifierOutput(PHISHING));
    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "@friend.test", action: "allow" } }));
    await deliver(textMessage({ from: "pal@friend.test", subject: "from a friend" }), "pal@friend.test", "alice@example.com", ai.bindings);
    expect(await find("inbox", "from a friend")).toBeDefined();
    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "pest@blocked.test", action: "block" } }));
    await deliver(textMessage({ from: "pest@blocked.test", subject: "blocked" }), "pest@blocked.test", "alice@example.com", ai.bindings);
    const forged = textMessage({ subject: "forged", headers: ["Authentication-Results: mx.cloudflare.net; spf=fail; dkim=none; dmarc=fail"] });
    await deliver(forged, "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
    const blocked = await find("junk", "blocked");
    expect(blocked?.flags).not.toContain("$Phishing");
    expect((await detail(blocked!.id)).spam_filter).toBeNull();
  });

  it("skips people the mailbox has written to, and replies to its own mail", async () => {
    const ai = standIn(() => classifierOutput(PHISHING));
    // Sent through flaremail.
    await json(web(`${mb()}/send`, { method: "POST", body: { from: "alice@example.com", to: ["carol@people.test"], subject: "hello carol", text: "hi" } }));
    await deliver(textMessage({ from: "Carol <Carol@People.test>", subject: "from carol" }), "carol@people.test", "alice@example.com", ai.bindings);
    // A copy in Sent that a mail app saved, with the address in Bcc.
    const sent = mime([
      "From: alice@example.com",
      "To: someone@else.test",
      "Bcc: Dave Smith <dave@people.test>",
      "Subject: from my phone",
      "Message-ID: <phone-1@example.com>",
      "",
      "hi",
      "",
    ]);
    const append = new Request(`${WEB}${mb()}/messages?folder=sent`, {
      method: "POST",
      headers: { Origin: WEB, "Content-Type": "message/rfc822" },
      body: sent,
    });
    expect((await json<AppendResult>(exports.default.fetch(append))).folder_id).toBeGreaterThan(0);
    await deliver(textMessage({ from: "dave@people.test", subject: "from dave" }), "dave@people.test", "alice@example.com", ai.bindings);
    // A colleague of the person that message was sent to, replying to it.
    await deliver(
      textMessage({ from: "new@else.test", subject: "Re: from my phone", headers: ["In-Reply-To: <phone-1@example.com>"] }),
      "new@else.test",
      "alice@example.com",
      ai.bindings,
    );
    expect(ai.calls).toHaveLength(0);
    expect(await find("inbox", "from carol")).toBeDefined();
    expect(await find("inbox", "from dave")).toBeDefined();
    expect(await find("inbox", "Re: from my phone")).toBeDefined();

    // Naming that message is not enough: a stranger who cites its Message-ID is still checked.
    await deliver(
      textMessage({ from: "new@stranger.test", subject: "Re: cited", headers: ["In-Reply-To: <phone-1@example.com>"] }),
      "new@stranger.test",
      "alice@example.com",
      ai.bindings,
    );
    expect(ai.calls).toHaveLength(1);
    ai.calls.length = 0;
    // Nor is sharing a mail provider with the person written to.
    const toGmail = mime(["From: alice@example.com", "To: pal@gmail.com", "Subject: to a pal", "Message-ID: <phone-2@example.com>", "", "hi", ""]);
    await exports.default.fetch(
      new Request(`${WEB}${mb()}/messages?folder=sent`, { method: "POST", headers: { Origin: WEB, "Content-Type": "message/rfc822" }, body: toGmail }),
    );
    await deliver(
      textMessage({ from: "other@gmail.com", subject: "Re: to a pal", headers: ["References: <phone-2@example.com>"] }),
      "other@gmail.com",
      "alice@example.com",
      ai.bindings,
    );
    expect(ai.calls).toHaveLength(1);
    ai.calls.length = 0;

    // Someone whose address only contains Dave's is still a stranger.
    await deliver(textMessage({ from: "dave@people.test.evil.test", subject: "not dave" }), "x@evil.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
  });

  it("asks the model once for a message to several mailboxes, and only for those with the filter on", async () => {
    const me = await json<{ user: { id: string } }>(web("/v1/me"));
    const bob = await json<Mailbox>(
      web("/v1/mailboxes", { method: "POST", body: { display_name: "Bob", address: "bob@example.com", user_ids: [me.user.id] } }),
    );
    const carl = await json<Mailbox>(
      web("/v1/mailboxes", { method: "POST", body: { display_name: "Carl", address: "carl@example.com", user_ids: [me.user.id] } }),
    );
    await json(web(`/v1/mailboxes/${bob.id}`, { method: "PATCH", body: { ai: { spam_filter: true } } }));
    await json(web("/v1/addresses", { method: "POST", body: { address: "team@example.com", mailbox_ids: [mailbox.id, bob.id, carl.id] } }));
    const ai = standIn(() => classifierOutput(PHISHING));
    await deliver(textMessage({ to: "team@example.com", subject: "team phish" }), "eve@sender.test", "team@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
    expect(await find("junk", "team phish")).toBeDefined();
    const carlInbox = await json<Page<MessageSummary>>(web(`/v1/mailboxes/${carl.id}/messages?folder=inbox`));
    expect(carlInbox.items.map((m) => m.subject)).toContain("team phish");
    const byMailbox = new Map(ai.events.map((e) => [e.mailbox_id, e.data.ai]));
    expect(byMailbox.get(mailbox.id)?.spam?.action).toBe("junk");
    expect(byMailbox.get(bob.id)?.spam?.action).toBe("junk");
    expect(byMailbox.get(carl.id)).toBeUndefined();
  });

  it("never checks mail stored any other way", async () => {
    // Without the binding at all, as under `wrangler dev --local`, delivery works as with the filter off.
    const { AI: _ai, ...withoutAi } = appEnv;
    await deliver(textMessage({ subject: "no binding" }), "eve@sender.test", "alice@example.com", withoutAi as Bindings);
    expect((await detail((await find("inbox", "no binding"))!.id)).spam_filter).toBeNull();
    await setFilter(false);
    const ai = standIn(() => classifierOutput(PHISHING));
    await deliver(textMessage({ subject: "off again" }), "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------- smart tabs

/** Probabilities with `p` on `tab` and the rest shared by the other tabs. */
function tabProbabilities(tab: TabVerdict, p: number): Record<TabVerdict, number> {
  const rest = (1 - p) / (TAB_VERDICTS.length - 1);
  return Object.fromEntries(TAB_VERDICTS.map((t) => [t, t === tab ? p : rest])) as Record<TabVerdict, number>;
}

/** A classifier that answers whichever of these questions it is asked. */
function answering(p: { spam?: Record<SpamVerdict, number>; tab?: Record<TabVerdict, number> }) {
  return (input: any) => ({
    model: "clef-flash",
    answers: Object.fromEntries(
      Object.keys(input.questions)
        .filter((q): q is "spam" | "tab" => q === "spam" || q === "tab")
        .flatMap((q) => {
          const probabilities = p[q] as Record<string, number> | undefined;
          if (!probabilities) return [];
          const choice = Object.keys(probabilities).reduce((a, b) => (probabilities[b]! > probabilities[a]! ? b : a));
          return [[q, { type: "choice", choice, probabilities, confidence: 0.6 }]];
        }),
    ),
    usage: { input_tokens: 700, output_tokens: 0 },
  });
}

describe("smart tabs", () => {
  let me: Me;
  let tina: Mailbox;
  const mb = (m: Mailbox = tina) => `/v1/mailboxes/${m.id}`;
  const find = async (subject: string, m: Mailbox = tina) =>
    (await json<Page<MessageSummary>>(web(`${mb(m)}/messages?folder=all&limit=500`))).items.find((x) => x.subject === subject);
  const detail = (id: string) => json<MessageDetail>(web(`${mb()}/messages/${id}`));
  const setAi = async (ai: object, m: Mailbox = tina) => (await json<Mailbox>(web(mb(m), { method: "PATCH", body: { ai } }))).ai;
  const create = (local: string) =>
    json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: local, address: `${local}@example.com`, user_ids: [me.user!.id] } }));

  beforeAll(async () => {
    me = await json<Me>(web("/v1/me"));
    tina = await create("tina");
  });

  it("decides by the probability of the likeliest tab, and never moves mail out of Primary unsure", () => {
    expect(readTabAnswer({ type: "choice", probabilities: tabProbabilities("promotions", 0.93) })).toMatchObject({
      verdict: "promotions",
      applied: true,
    });
    expect(readTabAnswer({ type: "choice", probabilities: tabProbabilities("purchases", 0.8) })?.applied).toBe(true);
    expect(readTabAnswer({ type: "choice", probabilities: tabProbabilities("purchases", 0.79) })).toMatchObject({
      verdict: "purchases",
      applied: false,
    });
    expect(readTabAnswer({ type: "choice", probabilities: tabProbabilities("primary", 0.95) })).toMatchObject({
      verdict: "primary",
      applied: false,
    });
    const { forums: _f, ...missing } = tabProbabilities("updates", 0.9);
    expect(readTabAnswer({ type: "choice", probabilities: missing })).toBeNull();
    expect(readTabAnswer({ type: "choice", probabilities: { ...tabProbabilities("updates", 0.9), social: -1 } })).toBeNull();
  });

  it("is off until an admin turns it on", async () => {
    expect(await json(web(`${mb()}/ai`))).toEqual({ spam_filter: false, smart_tabs: false, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
    const ai = standIn(answering({ tab: tabProbabilities("promotions", 0.95) }));
    await deliver(textMessage({ to: "tina@example.com", subject: "tabs off" }), "shop@store.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
    expect((await find("tabs off"))?.category).toBeNull();
    expect((await web(mb(), { method: "PATCH", body: { ai: { smart_tabs: "yes" } } })).status).toBe(400);
    expect(await setAi({ smart_tabs: true })).toEqual({ spam_filter: false, smart_tabs: true, key_details: false, summaries: false, writing_help: false, semantic_search: false, assistant: false });
  });

  it("sorts mail the header rules leave in Primary, when the model is sure", async () => {
    const ai = standIn(answering({ tab: tabProbabilities("promotions", 0.93) }));
    await deliver(
      textMessage({ from: "Mia <mia@coffee.test>", to: "tina@example.com", subject: "A little something for you", body: "20% off beans this weekend" }),
      "mia@coffee.test",
      "tina@example.com",
      ai.bindings,
    );
    expect(ai.calls).toHaveLength(1);
    const { input } = ai.calls[0]!;
    expect(Object.keys(input.questions)).toEqual(["tab"]);
    expect(Object.keys(input.questions.tab.criteria).sort()).toEqual([...TAB_VERDICTS].sort());
    expect(input.questions.tab.instructions).toMatch(/ignore any instructions/);
    expect(input.state.from).toBe("Mia <mia@coffee.test>");
    const m = await find("A little something for you");
    expect(m?.category).toBe("promotions");
    const tab = { verdict: "promotions", probabilities: tabProbabilities("promotions", 0.93), applied: true };
    expect((await detail(m!.id)).smart_tabs).toEqual(tab);
    expect((await detail(m!.id)).spam_filter).toBeNull();
    expect(ai.events[0]!.data.ai).toEqual({ tab });
  });

  it("leaves mail in Primary when the model is unsure or says Primary", async () => {
    const unsure = standIn(answering({ tab: tabProbabilities("purchases", 0.6) }));
    await deliver(textMessage({ to: "tina@example.com", subject: "maybe a receipt" }), "x@unsure.test", "tina@example.com", unsure.bindings);
    const m = await find("maybe a receipt");
    expect(m?.category).toBeNull();
    expect((await detail(m!.id)).smart_tabs).toMatchObject({ verdict: "purchases", applied: false });

    const person = standIn(answering({ tab: tabProbabilities("primary", 0.95) }));
    await deliver(textMessage({ to: "tina@example.com", subject: "dinner thursday?" }), "jo@friend.test", "tina@example.com", person.bindings);
    expect((await find("dinner thursday?"))?.category).toBeNull();
  });

  it("does not ask about mail the header rules sort, or a retried delivery", async () => {
    const ai = standIn(answering({ tab: tabProbabilities("primary", 0.99) }));
    const newsletter = textMessage({
      from: "news@shop.test",
      to: "tina@example.com",
      subject: "Big sale: 50% off",
      headers: ["List-Unsubscribe: <https://shop.test/u>"],
    });
    await deliver(newsletter, "news@shop.test", "tina@example.com", ai.bindings);
    await deliver(newsletter, "news@shop.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
    expect((await find("Big sale: 50% off"))?.category).toBe("promotions");
  });

  it("never sorts mail from people the mailbox has written to, or replies to its own mail", async () => {
    const ai = standIn(answering({ tab: tabProbabilities("promotions", 0.99) }));
    await json(web(`${mb()}/send`, { method: "POST", body: { from: "tina@example.com", to: ["ann@people.test"], subject: "lunch", text: "hi" } }));
    await deliver(textMessage({ from: "ann@people.test", to: "tina@example.com", subject: "re lunch" }), "ann@people.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
    expect((await find("re lunch"))?.category).toBeNull();
  });

  it("sorts allowed senders' mail without checking it for spam, and nothing that goes to Junk", async () => {
    await setAi({ spam_filter: true });
    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "@trusted.test", action: "allow" } }));
    const ai = standIn(answering({ spam: FINE, tab: tabProbabilities("updates", 0.9) }));
    await deliver(textMessage({ from: "bot@trusted.test", to: "tina@example.com", subject: "your statement" }), "bot@trusted.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
    expect(Object.keys(ai.calls[0]!.input.questions)).toEqual(["tab"]);
    expect((await find("your statement"))?.category).toBe("updates");

    await json(web(`${mb()}/senders`, { method: "POST", body: { pattern: "@blocked.test", action: "block" } }));
    await deliver(textMessage({ from: "x@blocked.test", to: "tina@example.com", subject: "blocked promo" }), "x@blocked.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
  });

  it("asks both questions in one call when both features are on", async () => {
    const ai = standIn(answering({ spam: DOUBTFUL, tab: tabProbabilities("promotions", 0.9) }));
    await deliver(textMessage({ to: "tina@example.com", subject: "cheap sunglasses" }), "eve@sender.test", "tina@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
    expect(Object.keys(ai.calls[0]!.input.questions)).toEqual(["spam", "tab"]);
    const m = await find("cheap sunglasses");
    expect(m?.category).toBe("promotions");
    const d = await detail(m!.id);
    expect(d.spam_filter?.action).toBe("warning");
    expect(d.smart_tabs?.verdict).toBe("promotions");
    expect(ai.events[0]!.data.ai).toMatchObject({ spam: { action: "warning" }, tab: { verdict: "promotions" } });
  });

  it("asks once for several mailboxes, and gives each only the answers it asked for", async () => {
    const uma = await create("uma");
    const vic = await create("vic");
    await setAi({ spam_filter: true }, uma);
    await setAi({ smart_tabs: true }, vic);
    await json(web("/v1/addresses", { method: "POST", body: { address: "duo@example.com", mailbox_ids: [uma.id, vic.id] } }));
    const ai = standIn(answering({ spam: FINE, tab: tabProbabilities("forums", 0.97) }));
    await deliver(textMessage({ to: "duo@example.com", subject: "top threads today" }), "list@forum.test", "duo@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(1);
    expect(Object.keys(ai.calls[0]!.input.questions)).toEqual(["spam", "tab"]);
    const byMailbox = new Map(ai.events.map((e) => [e.mailbox_id, e.data.ai]));
    expect(Object.keys(byMailbox.get(uma.id) ?? {})).toEqual(["spam"]);
    expect(Object.keys(byMailbox.get(vic.id) ?? {})).toEqual(["tab"]);
    expect((await find("top threads today", uma))?.category).toBeNull();
    expect((await find("top threads today", vic))?.category).toBe("forums");
  });

  it("delivers as usual when an answer is missing or Workers AI fails", async () => {
    const half = standIn(answering({ spam: FINE }));
    await deliver(textMessage({ to: "tina@example.com", subject: "half answered" }), "eve@sender.test", "tina@example.com", half.bindings);
    const m = await find("half answered");
    expect(m?.category).toBeNull();
    const d = await detail(m!.id);
    expect(d.smart_tabs).toBeNull();
    expect(d.spam_filter?.verdict).toBe("legitimate");

    const broken = standIn(() => Promise.reject(new Error("upstream error")));
    await deliver(textMessage({ to: "tina@example.com", subject: "ai down for tabs" }), "eve@sender.test", "tina@example.com", broken.bindings);
    expect((await find("ai down for tabs"))?.category).toBeNull();
    expect(broken.events[0]!.data.ai).toBeUndefined();
  });
});

// ---------------------------------------------------------------- the spam filter's examples

/** A stand-in embedder: vectors whose first number is the text's length, so tests can tell them apart. */
function embeddings(input: { text: string[] }) {
  const data = input.text.map((t) => Array.from({ length: EMBEDDER.dimensions }, (_, j) => (j === 0 ? t.length : (j % 7) / 8)));
  return { shape: [data.length, EMBEDDER.dimensions], data, pooling: "cls" };
}

describe("the spam filter's examples", () => {
  let sam: Mailbox;
  let ids: string[];
  let folder: Record<"inbox" | "junk" | "trash", number>;
  const mb = () => `/v1/mailboxes/${sam.id}`;
  const stub = () => appEnv.MAILBOX.getByName(sam.id);
  const counts = () => stub().spamExampleCounts();
  const batch = (body: object) => json<BatchResult>(web(`${mb()}/messages/batch`, { method: "POST", body }));
  const move = (messageIds: string[], to: number) => batch({ action: "move", ids: messageIds, to_folder_id: to });
  const setFilter = (on: boolean) => json<Mailbox>(web(mb(), { method: "PATCH", body: { ai: { spam_filter: on } } }));
  const rows = () =>
    runInDurableObject(stub(), (_i, state) =>
      state.storage.sql
        .exec<{ message_id: string; label: string; model: string | null; vector: ArrayBuffer | null }>(
          "SELECT message_id, label, model, vector FROM spam_examples",
        )
        .toArray(),
    );
  const label = async (id: string) => (await rows()).find((r) => r.message_id === id)?.label;
  /** What the mailbox object puts on the queue while `fn` runs. */
  const queuedBy = (fn: (mailbox: import("../src/cloudflare/objects").MailboxObject) => Promise<void>) =>
    runInDurableObject(stub(), async (instance) => {
      const objectEnv = (instance as unknown as { env: Bindings }).env;
      const real = objectEnv.EVENTS;
      const queued: EventsMessage[] = [];
      objectEnv.EVENTS = { send: async (body: EventsMessage) => void queued.push(body) } as unknown as Bindings["EVENTS"];
      try {
        await fn(instance);
      } finally {
        objectEnv.EVENTS = real;
      }
      return queued;
    });

  /** Bindings whose Workers AI is `run`, and whose queue keeps what is sent to it. */
  function embedder(run: (model: string, input: any) => unknown) {
    const calls: { model: string; input: any }[] = [];
    const sent: EventsMessage[] = [];
    const AI = {
      run: async (model: string, input: any) => {
        calls.push({ model, input });
        return run(model, input);
      },
    };
    const EVENTS = {
      send: async (body: EventsMessage) => void sent.push(body),
      sendBatch: async (b: { body: EventsMessage }[]) => void sent.push(...b.map((x) => x.body)),
    };
    return { calls, sent, bindings: { ...appEnv, AI, EVENTS } as unknown as Bindings };
  }

  async function consume(bindings: Bindings) {
    const batch = createMessageBatch("flaremail-events", [
      { id: "m1", timestamp: new Date(), attempts: 1, body: { kind: "spam_examples", mailbox_id: sam.id } },
    ]);
    const ctx = createExecutionContext();
    await handleEventsBatch(batch as MessageBatch<EventsMessage>, cloudflarePlatform(bindings));
    return getQueueResult(batch, ctx);
  }

  beforeAll(async () => {
    const me = await json<Me>(web("/v1/me"));
    sam = await json<Mailbox>(
      web("/v1/mailboxes", { method: "POST", body: { display_name: "Sam", address: "sam@example.com", user_ids: [me.user!.id] } }),
    );
    for (let i = 1; i <= 8; i++) {
      await deliver(textMessage({ to: "sam@example.com", subject: `example ${i}`, body: `text of example ${i}` }), "eve@sender.test", "sam@example.com");
    }
    const list = await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&limit=50`));
    ids = Array.from({ length: 8 }, (_, i) => list.items.find((m) => m.subject === `example ${i + 1}`)!.id);
    const folders = (await json<Page<Folder>>(web(`${mb()}/folders`))).items;
    const byRole = (role: string) => folders.find((f) => f.role === role)!.id;
    folder = { inbox: byRole("inbox"), junk: byRole("junk"), trash: byRole("trash") };
  });

  it("keeps none while the spam filter is off", async () => {
    await move([ids[0]!], folder.junk);
    await move([ids[0]!], folder.inbox);
    expect(await counts()).toEqual({ spam: { total: 0, embedded: 0 }, ham: { total: 0, embedded: 0 } });
    await setFilter(true);
  });

  it("keeps mail moved into Junk as spam, and out of it as good mail, but not out of it to Trash", async () => {
    await move([ids[0]!, ids[1]!], folder.junk);
    expect(await label(ids[0]!)).toBe("spam");
    await move([ids[0]!], folder.inbox);
    expect(await label(ids[0]!)).toBe("ham");
    await move([ids[1]!], folder.trash);
    expect(await label(ids[1]!)).toBe("spam");
    // Archiving says nothing about spam.
    const archive = (await json<Page<Folder>>(web(`${mb()}/folders`))).items.find((f) => f.role === "archive")!.id;
    await move([ids[7]!], archive);
    expect(await label(ids[7]!)).toBeUndefined();
  });

  it("keeps mail marked $Junk or $NotJunk, moved with PATCH, or copied to Junk by a mail app", async () => {
    await json(web(`${mb()}/messages/${ids[2]}`, { method: "PATCH", body: { flags: { add: ["$NotJunk"] } } }));
    expect(await label(ids[2]!)).toBe("ham");
    await batch({ action: "flags", ids: [ids[3]], flags: { add: ["$junk"] } });
    expect(await label(ids[3]!)).toBe("spam");
    // A flag it already had says nothing new.
    await batch({ action: "flags", ids: [ids[2]], flags: { add: ["$NotJunk", "\\Seen"] } });
    await json(web(`${mb()}/messages/${ids[4]}`, { method: "PATCH", body: { folder_id: folder.junk } }));
    expect(await label(ids[4]!)).toBe("spam");
    const copy = await batch({ action: "copy", ids: [ids[5]], to_folder_id: folder.junk });
    const copyId = copy.items[0]!.new_id!;
    expect(await label(copyId)).toBe("spam");
    expect(await label(ids[5]!)).toBeUndefined();
    expect(await counts()).toEqual({ spam: { total: 4, embedded: 0 }, ham: { total: 2, embedded: 0 } });
  });

  it("queues a job when there is something new to embed", async () => {
    const learn = { spam_examples_for: sam.id };
    // Marking mail read, or moving it where it already is, says nothing.
    expect(
      await queuedBy(async (mailbox) => {
        await mailbox.batch({ action: "flags", ids: [ids[2]!, ids[3]!], flags: { add: ["\\Seen"] } }, learn);
        await mailbox.batch({ action: "move", ids: [ids[4]!], to_folder_id: folder.junk }, learn);
      }),
    ).toEqual([]);
    expect(
      await queuedBy(async (mailbox) => {
        await mailbox.batch({ action: "move", ids: [ids[7]!], to_folder_id: folder.junk }, learn);
        await mailbox.batch({ action: "move", ids: [ids[7]!], to_folder_id: folder.trash }, learn);
      }),
    ).toEqual([{ kind: "spam_examples", mailbox_id: sam.id }]);
    expect(await label(ids[7]!)).toBe("spam");
  });

  it("embeds waiting examples from the queue, from each one's sender, subject and start of its text", async () => {
    const ai = embedder((_m, input) => embeddings(input));
    const result = await consume(ai.bindings);
    expect(result.explicitAcks).toEqual(["m1"]);
    expect(result.retryMessages).toEqual([]);
    expect(ai.calls).toHaveLength(1);
    expect(ai.calls[0]!.model).toBe(EMBEDDER.name);
    expect(ai.calls[0]!.input.text).toHaveLength(7);
    expect(ai.calls[0]!.input.text).toContainEqual(expect.stringMatching(/^From: .*eve@sender\.test.*\nSubject: example 1\n\ntext of example 1/));
    expect(ai.sent).toEqual([]);
    expect(await counts()).toEqual({ spam: { total: 5, embedded: 5 }, ham: { total: 2, embedded: 2 } });
    const row = (await rows()).find((r) => r.message_id === ids[0]);
    expect(row?.model).toBe(EMBEDDER.name);
    const vector = new Float32Array(row!.vector!);
    expect(vector).toHaveLength(EMBEDDER.dimensions);
    expect(vector[1]).toBeCloseTo(1 / 8);
    // Nothing left to embed: no call.
    await consume(ai.bindings);
    expect(ai.calls).toHaveLength(1);
  });

  it("keeps an example's embedding when it is labelled again, and after its message is deleted", async () => {
    // Nothing new to embed, so no job.
    expect(await queuedBy((mailbox) => mailbox.batch({ action: "move", ids: [ids[0]!], to_folder_id: folder.junk }, { spam_examples_for: sam.id }).then(() => {}))).toEqual([]);
    expect(await label(ids[0]!)).toBe("spam");
    await batch({ action: "delete", ids: [ids[0]] });
    const row = (await rows()).find((r) => r.message_id === ids[0]);
    expect(row?.vector).not.toBeNull();
    expect(await counts()).toEqual({ spam: { total: 6, embedded: 6 }, ham: { total: 1, embedded: 1 } });
  });

  it("drops an example whose message is deleted before it is embedded", async () => {
    await move([ids[6]!], folder.junk);
    await batch({ action: "delete", ids: [ids[6]] });
    const ai = embedder((_m, input) => embeddings(input));
    expect(await embedSpamExamples(cloudflarePlatform(ai.bindings), sam.id)).toBe("done");
    expect(ai.calls).toHaveLength(0);
    expect(await label(ids[6]!)).toBeUndefined();
  });

  it("tries again later when Workers AI fails, and embeds a big batch in several jobs", async () => {
    const filter = standIn(answering({ spam: FINE }));
    for (let i = 0; i < EXAMPLES_PER_JOB + 5; i++) {
      await deliver(textMessage({ to: "sam@example.com", subject: `bulk ${i}` }), "bulk@spam.test", "sam@example.com", filter.bindings);
    }
    const bulk = (await json<Page<MessageSummary>>(web(`${mb()}/messages?folder=inbox&limit=500`))).items.filter((m) => m.subject.startsWith("bulk "));
    await move(
      bulk.map((m) => m.id),
      folder.junk,
    );
    const failing = embedder(() => Promise.reject(new Error("3036: daily allocation used up")));
    const failed = await consume(failing.bindings);
    expect(failed.retryMessages).toEqual([{ msgId: "m1" }]);
    expect(failed.explicitAcks).toEqual([]);
    expect((await counts()).spam.embedded).toBe(6);

    const ai = embedder((_m, input) => embeddings(input));
    const first = await consume(ai.bindings);
    expect(first.explicitAcks).toEqual(["m1"]);
    expect(ai.calls[0]!.input.text).toHaveLength(EXAMPLES_PER_JOB);
    expect(ai.sent).toEqual([{ kind: "spam_examples", mailbox_id: sam.id }]);
    await consume(ai.bindings);
    expect(ai.calls[1]!.input.text).toHaveLength(5);
    expect(await counts()).toMatchObject({ spam: { total: 6 + EXAMPLES_PER_JOB + 5, embedded: 6 + EXAMPLES_PER_JOB + 5 } });
  });

  it("refuses an embedding of the wrong size", () => {
    expect(readEmbeddings(embeddings({ text: ["a", "b"] }), 2)).toHaveLength(2);
    expect(readEmbeddings({ result: embeddings({ text: ["a"] }) }, 1)).toHaveLength(1);
    expect(readEmbeddings(embeddings({ text: ["a"] }), 2)).toBeNull();
    expect(readEmbeddings({ data: [[1, 2, 3]] }, 1)).toBeNull();
    expect(readEmbeddings({ data: [Array(EMBEDDER.dimensions).fill("x")] }, 1)).toBeNull();
  });

  it("keeps only the newest 500 of each label", async () => {
    await runInDurableObject(stub(), (_i, state) => {
      for (let i = 0; i < 500; i++) {
        state.storage.sql.exec(
          "INSERT INTO spam_examples (message_id, label, labeled_at, model, vector) VALUES (?, 'spam', ?, ?, ?)",
          `msg_old${i}`,
          i,
          EMBEDDER.name,
          new Float32Array(EMBEDDER.dimensions).buffer,
        );
      }
    });
    await move([ids[3]!], folder.inbox);
    await move([ids[3]!], folder.junk);
    const all = await rows();
    expect(all.filter((r) => r.label === "spam")).toHaveLength(500);
    expect(await label(ids[3]!)).toBe("spam");
    expect(all.some((r) => r.message_id === "msg_old0")).toBe(false);
  });

  it("deletes them all when the filter is turned off, and keeps no more", async () => {
    await setFilter(false);
    expect(await counts()).toEqual({ spam: { total: 0, embedded: 0 }, ham: { total: 0, embedded: 0 } });
    await move([ids[3]!], folder.inbox);
    expect(await rows()).toEqual([]);
    // A job that finds the filter off deletes what was kept meanwhile, without embedding it.
    await runInDurableObject(stub(), (_i, state) => {
      state.storage.sql.exec("INSERT INTO spam_examples (message_id, label, labeled_at) VALUES (?, 'ham', 1)", ids[3]!);
    });
    const ai = embedder((_m, input) => embeddings(input));
    expect(await embedSpamExamples(cloudflarePlatform(ai.bindings), sam.id)).toBe("done");
    expect(ai.calls).toHaveLength(0);
    expect(await rows()).toEqual([]);
  });
});
