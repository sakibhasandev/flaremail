// Who may open a mailbox, checked by requireMailbox for each kind of credential: what an API
// key's permissions allow, what each credential's scope covers, the 404 that does not reveal a
// mailbox to a credential that cannot open it, proxy tokens whose app password is gone, and
// sending from a disabled mailbox. Storage is shared by the tests in this file.

import { beforeAll, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import type { CreateAppPasswordResponse, Domain, Mailbox, Me, Permission, ScopeType, User } from "@flaremail/api";
import type { AppEnv } from "../src/env";
import { requireMailbox, type AuthContext, type MailboxNeed } from "../src/auth/context";
import { db } from "../src/directory/db";
import { getUser, type ApiKeyRow, type UserRow } from "../src/directory/directory";
import { aliceMailbox, json, web } from "./helpers";

const appEnv = env as unknown as AppEnv;

let me: Me;
let alice: Mailbox;
let team: Mailbox;
let off: Mailbox;
let adm: Domain;
let owner: UserRow;
let bob: UserRow;
let alicePassword: string;
let offPassword: string;

beforeAll(async () => {
  // alice@example.com also has postmaster@adm.test; team@adm.test is wholly on adm.test. Bob opens only alice's mailbox.
  ({ me, mailbox: alice } = await aliceMailbox());
  adm = await json<Domain>(web("/v1/domains", { method: "POST", body: { name: "adm.test", mode: "manual" } }));
  team = await json<Mailbox>(web("/v1/mailboxes", { method: "POST", body: { display_name: "Team", address: "team@adm.test" } }));
  await json(web("/v1/addresses", { method: "POST", body: { address: "postmaster@adm.test", mailbox_ids: [alice.id] } }));
  off = await json<Mailbox>(
    web("/v1/mailboxes", { method: "POST", body: { display_name: "Off", address: "off@example.com", user_ids: [me.user!.id] } }),
  );
  const bobUser = await json<User>(web("/v1/users", { method: "POST", body: { email: "bob@outside.test", role: "member", mailbox_ids: [alice.id] } }));
  const password = async (mailboxId: string) =>
    (await json<CreateAppPasswordResponse>(web("/v1/app-passwords", { method: "POST", body: { mailbox_id: mailboxId, label: "phone" } })))
      .app_password.id;
  alicePassword = await password(alice.id);
  offPassword = await password(off.id);
  await json(web(`/v1/mailboxes/${off.id}`, { method: "PATCH", body: { status: "disabled" } }));
  owner = (await getUser(db(appEnv), me.user!.id))!;
  bob = (await getUser(db(appEnv), bobUser.id))!;
});

function key(scopeType: ScopeType, scopeId: string | null, permissions: Permission[] = ["read", "send", "manage"]): AuthContext {
  const row: ApiKeyRow = {
    id: "key_test",
    label: "test",
    kind: "api",
    secret_hash: "",
    scope_type: scopeType,
    scope_id: scopeId,
    permissions,
    created_by: owner.id,
    created_at: 0,
    last_used_at: null,
  };
  return { kind: "api_key", key: row, permissions: new Set(permissions) };
}

const access = (user: UserRow | null, email = user?.email ?? "nobody@outside.test"): AuthContext => ({ kind: "access", email, user });
const proxy = (mailboxId: string, appPasswordId = alicePassword, userId = owner.id): AuthContext => ({
  kind: "proxy",
  mailboxId,
  appPasswordId,
  userId,
});

const opens = async (auth: AuthContext, mailboxId: string, need: MailboxNeed = "read") =>
  (await requireMailbox(appEnv, auth, mailboxId, need)).id;
const refuses = (auth: AuthContext, mailboxId: string, need: MailboxNeed, status: number, text: string) =>
  expect(requireMailbox(appEnv, auth, mailboxId, need)).rejects.toMatchObject({ status, text });

describe("API keys", () => {
  it("need the permission the operation needs, checked before the mailbox", async () => {
    await refuses(key("mailbox", alice.id, ["send", "manage"]), alice.id, "read", 403, "This API key lacks the read permission.");
    await refuses(key("mailbox", alice.id, ["read", "manage"]), alice.id, "send", 403, "This API key lacks the send permission.");
    await refuses(key("mailbox", alice.id, ["read", "send"]), alice.id, "write", 403, "This API key lacks the manage permission.");
    // A mailbox it could not open anyway gets the same answer, so the permission is checked first.
    await refuses(key("mailbox", team.id, ["send"]), alice.id, "read", 403, "This API key lacks the read permission.");
    expect(await opens(key("mailbox", alice.id, ["read"]), alice.id, "read")).toBe(alice.id);
    expect(await opens(key("mailbox", alice.id, ["send"]), alice.id, "send")).toBe(alice.id);
    expect(await opens(key("mailbox", alice.id, ["manage"]), alice.id, "write")).toBe(alice.id);
  });

  it("open only the mailbox, domain or deployment they are scoped to", async () => {
    await refuses(key("mailbox", team.id), alice.id, "read", 404, "Mailbox not found.");
    await refuses(key("mailbox", null), alice.id, "read", 404, "Mailbox not found.");
    // A domain-wide key opens the mailboxes wholly on its domain: alice's has an address elsewhere too.
    expect(await opens(key("domain", adm.id), team.id)).toBe(team.id);
    await refuses(key("domain", adm.id), alice.id, "read", 404, "Mailbox not found.");
    await refuses(key("domain", null), team.id, "read", 404, "Mailbox not found.");
    await refuses(key("domain", adm.id), "mbx_missing", "read", 404, "Mailbox not found.");
    expect(await opens(key("deployment", null), alice.id)).toBe(alice.id);
    expect(await opens(key("deployment", null), team.id)).toBe(team.id);
    // Past the scope, a mailbox that does not exist is not found either.
    await refuses(key("deployment", null), "mbx_missing", "read", 404, "Mailbox not found.");
  });
});

describe("people signed in to the web inbox", () => {
  it("open the mailboxes they are users of", async () => {
    expect(await opens(access(owner), alice.id, "send")).toBe(alice.id);
    expect(await opens(access(bob), alice.id, "write")).toBe(alice.id);
    // The owner is not a user of team's mailbox: owning the deployment does not open its mail.
    await refuses(access(owner), team.id, "read", 404, "Mailbox not found.");
    await refuses(access(bob), team.id, "read", 404, "Mailbox not found.");
    await refuses(access(bob), "mbx_missing", "read", 404, "Mailbox not found.");
  });

  it("must be flaremail users", async () => {
    await refuses(access(null, "stranger@outside.test"), alice.id, "read", 403, "stranger@outside.test is not a flaremail user. Ask the owner to add you.");
  });
});

describe("other credentials", () => {
  it("refuse the setup session, which opens no mail", async () => {
    await refuses({ kind: "setup" }, alice.id, "read", 403, "Mail opens in the web inbox once setup is finished.");
    await refuses({ kind: "setup" }, "mbx_missing", "read", 403, "Mail opens in the web inbox once setup is finished.");
  });

  it("let a proxy token open its own mailbox only, while its app password works", async () => {
    expect(await opens(proxy(alice.id), alice.id, "send")).toBe(alice.id);
    await refuses(proxy(alice.id), team.id, "read", 404, "Mailbox not found.");
    // An app password that is gone, or someone else's, no longer opens the mailbox: the proxy logs in again.
    await refuses(proxy(alice.id, "apw_gone"), alice.id, "read", 401, "This app password no longer opens this mailbox.");
    await refuses(proxy(alice.id, alicePassword, bob.id), alice.id, "read", 401, "This app password no longer opens this mailbox.");
    await refuses(proxy(alice.id, offPassword), alice.id, "read", 401, "This app password no longer opens this mailbox.");
  });
});

describe("a disabled mailbox", () => {
  it("can be read and changed, but not sent from", async () => {
    expect(await opens(access(owner), off.id, "read")).toBe(off.id);
    expect(await opens(access(owner), off.id, "write")).toBe(off.id);
    expect(await opens(key("deployment", null), off.id, "write")).toBe(off.id);
    expect(await opens(proxy(off.id, offPassword), off.id, "read")).toBe(off.id);
    await refuses(access(owner), off.id, "send", 403, "This mailbox is disabled.");
    await refuses(key("deployment", null), off.id, "send", 403, "This mailbox is disabled.");
    await refuses(key("mailbox", off.id), off.id, "send", 403, "This mailbox is disabled.");
    await refuses(proxy(off.id, offPassword), off.id, "send", 403, "This mailbox is disabled.");
  });
});
