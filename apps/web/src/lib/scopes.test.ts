import { describe, expect, it } from "vitest";
import type { Mailbox } from "@flaremail/api";
import { scopeLabel, scopeOptions } from "./scopes";

const mailbox = (id: string, display_name: string, addresses: string[]) => ({ id, display_name, addresses }) as Mailbox;
const domains = [
  { id: "d1", name: "example.com" },
  { id: "d2", name: "example.org" },
];

describe("scopeOptions", () => {
  it("offers a member their mailboxes only", () => {
    const me = { mailboxes: [mailbox("mb1", "Ann", ["ann@example.com"]), mailbox("mb2", "Shared", [])], admin_domain_ids: [], is_owner: false };
    expect(scopeOptions(me, undefined)).toEqual([
      { value: "mailbox:mb1", label: "Mailbox: Ann (ann@example.com)", scope_type: "mailbox", scope_id: "mb1" },
      // A mailbox without an address yet goes by its ID.
      { value: "mailbox:mb2", label: "Mailbox: Shared (mb2)", scope_type: "mailbox", scope_id: "mb2" },
    ]);
  });

  it("offers a domain admin the domains they administer, once the domains have loaded", () => {
    const me = { mailboxes: [], admin_domain_ids: ["d2"], is_owner: false };
    expect(scopeOptions(me, undefined)).toEqual([]);
    expect(scopeOptions(me, domains)).toEqual([{ value: "domain:d2", label: "Domain: example.org", scope_type: "domain", scope_id: "d2" }]);
  });

  it("offers the owner the whole deployment, last", () => {
    const options = scopeOptions({ mailboxes: [], admin_domain_ids: ["d1", "d2"], is_owner: true }, domains);
    expect(options.map((o) => o.value)).toEqual(["domain:d1", "domain:d2", "deployment"]);
    expect(options.at(-1)).toEqual({ value: "deployment", label: "Everything (whole deployment)", scope_type: "deployment", scope_id: null });
  });
});

describe("scopeLabel", () => {
  const options = scopeOptions({ mailboxes: [mailbox("mb1", "Ann", ["ann@example.com"])], admin_domain_ids: [], is_owner: true }, []);

  it("names a scope by its option, or by its type and ID when it has none", () => {
    expect(scopeLabel(options, "mailbox", "mb1")).toBe("Mailbox: Ann (ann@example.com)");
    expect(scopeLabel(options, "deployment", null)).toBe("Whole deployment");
    expect(scopeLabel(options, "domain", "d9")).toBe("domain d9");
  });
});
