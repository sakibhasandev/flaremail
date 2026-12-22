// How an endpoint is described for the API reference.

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/**
 * Who may call an endpoint.
 *
 * - `none`: no credential (the API hostname only).
 * - `any`: any credential.
 * - `read`, `send`, `manage`: that permission on the mailbox in the path.
 * - `admin`: the owner, a domain admin, or an API key with `manage`, within its scope.
 * - `owner`: the owner, or a deployment-wide API key with `manage`.
 * - `user`: a person signed in to the web inbox; API keys and proxy tokens are refused.
 * - `setup`: the setup session, during first-run setup.
 */
export type RouteAccess = "none" | "any" | "read" | "send" | "manage" | "admin" | "owner" | "user" | "setup";

export interface RouteQueryParam {
  name: string;
  type: "string" | "integer" | "boolean";
  description: string;
  required?: boolean;
  /** Can be given more than once, as in `?rcpt=a@example.com&rcpt=b@example.com`. */
  repeated?: boolean;
  /** The values it takes. */
  values?: readonly string[];
}

/** A request header an endpoint reads, such as `Idempotency-Key`. */
export type RouteHeaderParam = Omit<RouteQueryParam, "repeated">;

export interface RouteContent {
  /**
   * A type exported by index.ts, such as `SendRequest`, or `Page<MessageSummary>`,
   * or `Folder[]`. Omit it for content that is not JSON, such as a raw message.
   */
  type?: string;
  /** `application/json` unless given. */
  contentType?: string;
  description?: string;
}

export interface RouteBody extends RouteContent {
  /** The body may be left out. */
  optional?: boolean;
  /** Other kinds of body the endpoint takes, each with its own content type. */
  alternatives?: readonly RouteContent[];
}

export interface RouteResponse extends RouteContent {
  /** `200` unless given. `101` (a WebSocket) has no content. */
  status?: number;
  /** Response headers worth knowing, by name. */
  headers?: Record<string, string>;
}

export interface RouteDoc {
  method: HttpMethod;
  /** As the Worker routes it, with `:name` parameters, such as `/v1/mailboxes/:mailbox/messages/:id`. */
  path: string;
  /** The section it is listed under. */
  tag: string;
  /** A few words, such as "List messages". */
  summary: string;
  /** Markdown. What it does, its rules, and errors particular to it. */
  description?: string;
  access: RouteAccess;
  /** Path parameters that differ from the usual meaning of their name (see PATH_PARAMS). */
  params?: Record<string, string>;
  query?: readonly RouteQueryParam[];
  headers?: readonly RouteHeaderParam[];
  body?: RouteBody;
  /** What a successful call returns. Omit for `204 No Content`. */
  response?: RouteResponse;
  /** Other successful answers, such as `206 Partial Content`. */
  others?: readonly (RouteResponse & { status: number })[];
  /** Used only by the web inbox's own setup pages, and left out of the API reference. */
  internal?: boolean;
}
