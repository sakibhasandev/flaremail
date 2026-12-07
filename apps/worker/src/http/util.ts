import type { Context } from "hono";
import type { AppEnv } from "../env";
import type { AuthContext } from "../auth/context";
import { badRequest } from "../lib/errors";

export type HonoEnv = {
  Bindings: AppEnv;
  Variables: { auth: AuthContext; web: boolean };
};

export type Ctx = Context<HonoEnv>;

export async function readJson<T>(c: Ctx): Promise<T> {
  try {
    const body = (await c.req.json()) as unknown;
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

export function stringArray(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) {
    throw badRequest(`${name} must be an array of strings.`);
  }
  return value as string[];
}

export function optionalNumber(value: unknown, name: string): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw badRequest(`${name} must be a non-negative integer or null.`);
  }
  return value;
}
