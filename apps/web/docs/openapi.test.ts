import { describe, expect, it } from "vitest";
import { validate } from "@scalar/openapi-parser";
import { API_ROUTES } from "../../../packages/api/src/routes";
import { buildOpenApi } from "./openapi";

type Operation = { operationId: string; tags: string[]; security: unknown[]; responses: Record<string, unknown> };
type Document = {
  paths: Record<string, Record<string, Operation>>;
  components: { schemas: Record<string, unknown> };
  tags: { name: string }[];
};

describe("OpenAPI document", () => {
  const doc = buildOpenApi() as unknown as Document;
  const operations = Object.values(doc.paths).flatMap((p) => Object.values(p));

  it("is a valid OpenAPI 3.1 document whose references all resolve", async () => {
    const result = await validate(doc as unknown as Record<string, unknown>);
    expect(result.errors ?? []).toEqual([]);
    expect(result.valid).toBe(true);
    const refs = [...JSON.stringify(doc).matchAll(/"\$ref":"#\/components\/schemas\/([^"]+)"/g)].map((m) => m[1]!);
    expect(refs.filter((name) => !(name in doc.components.schemas))).toEqual([]);
  });

  it("documents every public route, and no internal one", () => {
    const publicRoutes = API_ROUTES.filter((r) => !r.internal);
    expect(operations).toHaveLength(publicRoutes.length);
    for (const r of API_ROUTES) {
      const op = doc.paths[r.path.replace(/:(\w+)/g, "{$1}")]?.[r.method.toLowerCase()];
      if (r.internal) expect(op, `${r.method} ${r.path}`).toBeUndefined();
      else expect(op, `${r.method} ${r.path}`).toBeDefined();
    }
  });

  it("gives every operation a unique ID, a section, a success and an error response", () => {
    const ids = operations.map((o) => o.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    const tags = new Set(doc.tags.map((t) => t.name));
    for (const o of operations) {
      expect(tags.has(o.tags[0]!), o.operationId).toBe(true);
      // 101: the live updates' WebSocket.
      expect(Object.keys(o.responses).some((s) => /^(2\d\d|101)$/.test(s)), o.operationId).toBe(true);
      expect(o.responses.default, o.operationId).toBeDefined();
    }
  });

  it("documents a WebSocket upgrade with no body, and a body that may be left out", () => {
    const events = doc.paths["/v1/mailboxes/{mailbox}/events"]!.get!.responses["101"] as Record<string, unknown>;
    expect(events).toBeDefined();
    expect(events.content).toBeUndefined();
    const setup = doc.paths["/v1/domains/{domain}/setup"]!.post as unknown as { requestBody: { required: boolean } };
    expect(setup.requestBody.required).toBe(false);
    const send = doc.paths["/v1/mailboxes/{mailbox}/send"]!.post as unknown as {
      requestBody: { content: Record<string, unknown> };
      parameters: { name: string; in: string }[];
    };
    expect(Object.keys(send.requestBody.content).sort()).toEqual(["application/json", "message/rfc822"]);
    expect(send.parameters.some((p) => p.in === "header" && p.name === "Idempotency-Key")).toBe(true);
  });

  it("needs no credential only for signing in", () => {
    const open = operations.filter((o) => o.security.length === 0).map((o) => o.operationId);
    expect(open).toEqual(["post_sessions"]);
  });
});
