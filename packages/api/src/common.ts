// What the rest of the API's types are made of: IDs, times, errors and pages.

/** Mailbox, domain, user, credential and message IDs are strings with a type prefix, such as `mbx_…` or `msg_…`. */
export type Id = string;

/** Times are milliseconds since the Unix epoch, in UTC. */
export type Millis = number;

export type ErrorCode =
  | "bad_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "payload_too_large"
  | "mailbox_full"
  | "send_limit_reached"
  | "sender_not_allowed"
  | "recipient_suppressed"
  | "sending_failed"
  | "cloudflare_limit_reached"
  | "cloudflare_api_error"
  | "connection_failed"
  | "not_configured"
  | "ai_unavailable"
  | "internal";

export interface ApiErrorBody {
  error: { code: ErrorCode; message: string; details?: unknown };
}

/** A page of a list. Pass `next_cursor` back as `?cursor=` to get the next page. */
export interface Page<T> {
  items: T[];
  next_cursor: string | null;
}
