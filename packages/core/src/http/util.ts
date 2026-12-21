import type { Context } from "hono";
import type { UpdateMailboxAiRequest } from "@flaremail/api";
import type { Platform } from "../platform";
import { AI_FEATURES } from "../ai/settings";
import type { AuthContext } from "../auth/context";
import { badRequest } from "../lib/errors";

export type HonoEnv = {
  Bindings: Platform;
  Variables: {
    auth: AuthContext;
    web: boolean;
    /** Sends a request to the HTTP API in-process, as the MCP server's and Ask your inbox's tools do. */
    call: (request: Request) => Promise<Response>;
  };
};

export type Ctx = Context<HonoEnv>;

/** The request's body, which must be a JSON object. */
export async function readJson<T>(c: { req: { json(): Promise<unknown> } }): Promise<T> {
  try {
    const body = await c.req.json();
    if (body === null || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body as T;
  } catch {
    throw badRequest("The request body must be a JSON object.");
  }
}

export function intParam(value: string | undefined, name: string): number {
  const n = Number(value);
  if (!value || !Number.isSafeInteger(n) || n < 0) throw badRequest(`${name} must be a non-negative integer.`);
  return n;
}

export function optionalInt(value: string | undefined, name: string): number | undefined {
  return value === undefined || value === "" ? undefined : intParam(value, name);
}

export function requireString(value: unknown, name: string, max = 1000): string {
  if (typeof value !== "string" || !value.trim()) throw badRequest(`${name} is required.`);
  if (value.length > max) throw badRequest(`${name} is too long.`);
  return value.trim();
}

/** AI features to turn on or off, from a request's `name` field, such as `{"spam_filter": true}`. */
export function readAiChange(value: unknown, name: string): UpdateMailboxAiRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw badRequest(`${name} must be an object such as {"spam_filter": true}.`);
  }
  const change: UpdateMailboxAiRequest = {};
  for (const [key, on] of Object.entries(value)) {
    if (!(AI_FEATURES as readonly string[]).includes(key)) {
      throw badRequest(`${name} has an unknown feature, ${key}. Features: ${AI_FEATURES.join(", ")}.`);
    }
    if (typeof on !== "boolean") throw badRequest(`${name}.${key} must be true or false.`);
    change[key as keyof UpdateMailboxAiRequest] = on;
  }
  return change;
}

export function stringArray(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw badRequest(`${name} must be an array of strings.`);
  }
  return value as string[];
}
