// A small client for the Worker's /v1 API. The web inbox runs on the web
// hostname behind Cloudflare Access, so requests carry Access's cookie and no
// token of their own.

import type { ApiErrorBody, ErrorCode } from "@flaremail/api";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

type Query = Record<string, string | number | boolean | undefined | null | (string | number)[]>;

export function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) for (const v of value) params.append(key, String(v));
    else params.set(key, String(value));
  }
  const s = params.toString();
  return s ? `${path}?${s}` : path;
}

export interface RequestOptions {
  method?: string;
  query?: Query;
  body?: unknown;
  headers?: Record<string, string>;
  signal?: AbortSignal;
}

let reloading = false;

/** When the Access session ends, Access answers API calls with a redirect to its sign-in page. */
export function sessionEnded(): never {
  if (!reloading) {
    reloading = true;
    window.location.reload();
  }
  throw new ApiError(401, "unauthorized", "Your session has ended. Signing in again…");
}

export async function request(path: string, opts: RequestOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { Accept: "application/json", ...opts.headers };
  let body: BodyInit | undefined;
  if (opts.body !== undefined) {
    if (opts.body instanceof Blob || typeof opts.body === "string" || opts.body instanceof ArrayBuffer) {
      body = opts.body as BodyInit;
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.body);
    }
  }
  let res: Response;
  try {
    res = await fetch(withQuery(path, opts.query), {
      method: opts.method ?? "GET",
      headers,
      body,
      signal: opts.signal,
      credentials: "same-origin",
      redirect: "manual",
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") throw err;
    throw new ApiError(0, "internal", "Could not reach the server. Check your connection.");
  }
  if (res.type === "opaqueredirect" || res.status === 401) sessionEnded();
  if (!res.ok) {
    let code: ErrorCode = "internal";
    let message = `Request failed (${res.status}).`;
    try {
      const data = (await res.json()) as ApiErrorBody;
      code = data.error.code;
      message = data.error.message;
    } catch {
      // Not a JSON error body.
    }
    throw new ApiError(res.status, code, message);
  }
  return res;
}

export async function api<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const res = await request(path, opts);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/**
 * Whether a failed request may have been carried out all the same: the connection failed or
 * dropped (status 0, which can come after the server took the request), the server failed
 * (5xx), it is still at work on the same Idempotency-Key (409), or its answer could not be
 * read. Only another 4xx is a sure refusal.
 */
export function outcomeUnknown(err: unknown): boolean {
  if (!(err instanceof ApiError)) return true;
  return err.status === 0 || err.status === 409 || err.status >= 500;
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Something went wrong.";
}
