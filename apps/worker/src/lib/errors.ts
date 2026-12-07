import type { ErrorCode } from "@flaremail/api";

/**
 * An error that becomes a JSON error response with a stable code. The code
 * and status are also written into the message, because Durable Object RPC
 * carries only an error's message to the caller (see toApiError).
 */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ErrorCode,
    readonly text: string,
    readonly details?: unknown,
  ) {
    super(`[${code}:${status}] ${text}`);
  }
}

/** Recovers an ApiError, including one thrown inside a Durable Object. */
export function toApiError(err: unknown): ApiError | null {
  if (err instanceof ApiError) return err;
  if (err instanceof Error) {
    const m = /^\[([a-z_]+):(\d{3})\] ([\s\S]*)$/.exec(err.message);
    if (m) return new ApiError(Number(m[2]), m[1] as ErrorCode, m[3]!);
  }
  return null;
}

export const badRequest = (message: string, details?: unknown) =>
  new ApiError(400, "bad_request", message, details);
export const unauthorized = (message = "A valid credential is required.") =>
  new ApiError(401, "unauthorized", message);
export const forbidden = (message = "This credential may not do that.") =>
  new ApiError(403, "forbidden", message);
export const notFound = (what: string) => new ApiError(404, "not_found", `${what} not found.`);
export const conflict = (message: string) => new ApiError(409, "conflict", message);
export const notConfigured = (message: string) => new ApiError(503, "not_configured", message);
