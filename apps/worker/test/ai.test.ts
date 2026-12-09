// The AI groundwork and the spam filter (docs/ai-features.md, 3 and 4.1):
// the wrapper's failure handling, the filter's question and thresholds, its
// per-mailbox setting, which mail it skips, what it does with an answer, and
// the `ai` field of the message.received webhook.
//
// Workers AI has no local version, so these tests pass a stand-in `AI`
// binding of their own to the email handler; nothing reaches Cloudflare.
// Storage is shared by the tests in this file, so they build on each other.

import { beforeAll, describe, expect, it } from "vitest";
import { env, exports } from "cloudflare:workers";
import type {
  AppendResult,
  CreateApiKeyResponse,
  DeploymentDefaults,
  Mailbox,
  Me,
  MessageDetail,
  MessageSummary,
  Page,
  SpamVerdict,
  WebhookEvent,
} from "@flaremail/api";
import type { AppEnv } from "../src/env";
import { arrivalState, ARRIVAL_TIMEOUT_MS, classifySpam } from "../src/ai/arrival";
import { CLASSIFIER } from "../src/ai/models";
import { classifierAnswers, runModel } from "../src/ai/run";
import { readSpamAnswer } from "../src/ai/spam";
import { linkHosts } from "../src/mail/content";
import { indexMessage } from "../src/mail/ingest";
import type { EventsMessage } from "../src/queues/events";
import { aliceMailbox, api, deliver, json, mime, textMessage, web, WEB } from "./helpers";

const appEnv = env as unknown as AppEnv;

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
  bindings: AppEnv;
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
  return { calls, events, bindings: { ...appEnv, AI, EVENTS } as unknown as AppEnv };
}

// ---------------------------------------------------------------- the wrapper and the question

describe("calling Workers AI", () => {
  const read = (output: unknown) => (typeof output === "string" ? output : null);

  it("gives null instead of failing", async () => {
    const failing = { AI: { run: async () => Promise.reject(new Error("3036: daily allocation used up")) } } as unknown as AppEnv;
    expect(await runModel(failing, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    const unreadable = { AI: { run: async () => ({ nonsense: true }) } } as unknown as AppEnv;
    expect(await runModel(unreadable, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    expect(await runModel({ AI: undefined } as unknown as AppEnv, "m", {}, read, { timeoutMs: 1000 })).toBeNull();
    const ok = { AI: { run: async () => "answer" } } as unknown as AppEnv;
    expect(await runModel(ok, "m", {}, read, { timeoutMs: 1000 })).toBe("answer");
  });

  it("stops waiting at its time limit, or when aborted", async () => {
    const slow = { AI: { run: () => new Promise((resolve) => setTimeout(() => resolve("late"), 5000)) } } as unknown as AppEnv;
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
    expect(await classifySpam(ai.bindings, { parsed, index, search, links, auth: null })).toMatchObject({ verdict: "phishing" });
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
    expect(await json(web(`${mb()}/ai`))).toEqual({ spam_filter: false });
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
    expect(await json(api(user.key, `${mb()}/ai`))).toEqual({ spam_filter: false });
    expect((await api(user.key, mb(), { method: "PATCH", body: { ai: { spam_filter: true } } })).status).toBe(404);
    expect((await api(user.key, `${mb()}/ai`, { method: "PATCH", body: { spam_filter: true } })).status).toBe(404);
    expect(await json(api(user.key, `${mb()}/ai`))).toEqual({ spam_filter: false });

    expect(await setFilter(true)).toEqual({ spam_filter: true });
    expect(await json(web(`${mb()}/ai`))).toEqual({ spam_filter: true });
    const me = await json<Me>(web("/v1/me"));
    expect(me.mailboxes.find((m) => m.id === mailbox.id)?.ai).toEqual({ spam_filter: true });
    // A change that leaves AI out keeps it.
    expect((await json<Mailbox>(web(mb(), { method: "PATCH", body: { display_name: "Alice" } }))).ai).toEqual({ spam_filter: true });
  });

  it("starts new mailboxes with the deployment's default, which the owner sets", async () => {
    expect((await web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { tabs: true } } })).status).toBe(400);
    expect((await json<DeploymentDefaults>(web("/v1/defaults"))).mailbox_ai).toEqual({ spam_filter: false });
    const me = await json<Me>(web("/v1/me"));
    const create = (local: string, ai?: object) =>
      json<Mailbox>(
        web("/v1/mailboxes", { method: "POST", body: { display_name: local, address: `${local}@example.com`, user_ids: [me.user!.id], ai } }),
      );
    const dora = await create("dora");
    expect(dora.ai).toEqual({ spam_filter: false });
    expect((await create("erin", { spam_filter: true })).ai).toEqual({ spam_filter: true });
    await json(web("/v1/defaults", { method: "PUT", body: { mailbox_ai: { spam_filter: true } } }));
    expect((await create("fred")).ai).toEqual({ spam_filter: true });
    expect((await create("gina", { spam_filter: false })).ai).toEqual({ spam_filter: false });
    // Mailboxes made before keep their setting.
    expect(await json(web(`/v1/mailboxes/${dora.id}/ai`))).toEqual({ spam_filter: false });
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
    // A stranger replying to that message.
    await deliver(
      textMessage({ from: "new@stranger.test", subject: "Re: from my phone", headers: ["In-Reply-To: <phone-1@example.com>"] }),
      "new@stranger.test",
      "alice@example.com",
      ai.bindings,
    );
    expect(ai.calls).toHaveLength(0);
    expect(await find("inbox", "from carol")).toBeDefined();
    expect(await find("inbox", "from dave")).toBeDefined();
    expect(await find("inbox", "Re: from my phone")).toBeDefined();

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
    await deliver(textMessage({ subject: "no binding" }), "eve@sender.test", "alice@example.com", withoutAi as AppEnv);
    expect((await detail((await find("inbox", "no binding"))!.id)).spam_filter).toBeNull();
    await setFilter(false);
    const ai = standIn(() => classifierOutput(PHISHING));
    await deliver(textMessage({ subject: "off again" }), "eve@sender.test", "alice@example.com", ai.bindings);
    expect(ai.calls).toHaveLength(0);
  });
});
