// Builds the OpenAPI document that the API reference at /docs/ shows, from the
// route list in packages/api/src/routes.ts and the request and response types
// that packages/api/src/index.ts exports. It runs in Node: vite.docs.config.ts writes the
// document into the build as docs/openapi.json, and openapi.test.ts checks it.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createGenerator } from "ts-json-schema-generator";
import {
  API_ROUTES,
  PATH_PARAMS,
  ROUTE_TAGS,
  type RouteAccess,
  type RouteContent,
  type RouteDoc,
  type RouteResponse,
} from "../../../packages/api/src/routes";

type Schema = { [key: string]: unknown };

const API_DIR = new URL("../../../packages/api/", import.meta.url);
const TYPES_PATH = fileURLToPath(new URL("src/index.ts", API_DIR));
const API_DOC_PATH = fileURLToPath(new URL("../../docs/api.md", API_DIR));
const DOCS_URL = "https://github.com/sakibhasandev/flaremail/blob/main/docs/";
const REF = "#/components/schemas/";

const ACCESS: Record<RouteAccess, string> = {
  none: "No credential.",
  any: "Any credential.",
  read: "The `read` permission on the mailbox.",
  send: "The `send` permission on the mailbox.",
  manage: "The `manage` permission on the mailbox.",
  admin: "The owner, a domain admin, or an API key with `manage`, within its scope.",
  owner: "The owner, or a deployment-wide API key with `manage`.",
  user: "A person signed in to the web inbox. API keys and proxy tokens are refused.",
  setup: "The setup session, during first-run setup.",
};

/** JSON Schemas for the types that index.ts exports, keyed by a name OpenAPI accepts. */
function typeSchemas(typesPath = TYPES_PATH): Record<string, Schema> {
  // index.ts exports everything from a file for each part of the API, and holds no types itself.
  const parts = [...readFileSync(typesPath, "utf8").matchAll(/^export \* from "\.\/([\w-]+)";$/gm)].map((m) => m[1]!);
  const source = parts.map((part) => readFileSync(join(dirname(typesPath), `${part}.ts`), "utf8")).join("\n");
  // Generic types, such as Page<T>, have no schema of their own; see contentSchema.
  const names = [...source.matchAll(/^export (?:interface|type) (\w+)(<)?/gm)].filter((m) => !m[2]).map((m) => m[1]!);
  const generator = createGenerator({
    path: typesPath,
    expose: "export",
    topRef: false,
    jsDoc: "extended",
    skipTypeCheck: true,
    additionalProperties: true,
  });
  const found: Record<string, Schema> = {};
  for (const name of names) {
    const schema = generator.createSchema(name) as Schema & { definitions?: Record<string, Schema> };
    Object.assign(found, schema.definitions);
    delete schema.definitions;
    delete schema.$schema;
    found[name] = schema;
  }
  // Names such as Partial<X> are not valid component names, and references to
  // them are URI-encoded.
  const rename = (name: string) => name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "");
  const schemas: Record<string, Schema> = {};
  for (const [name, schema] of Object.entries(found)) schemas[rename(name)] = schema;
  const text = JSON.stringify(schemas).replace(
    /"#\/definitions\/([^"]+)"/g,
    (_, ref: string) => JSON.stringify(REF + rename(decodeURIComponent(ref))),
  );
  return JSON.parse(text) as Record<string, Schema>;
}

/** The schema for a type expression from the route list: `Name`, `Name[]` or `Page<Name>`. */
function typeSchema(expr: string, schemas: Record<string, Schema>): Schema {
  const type = expr.trim();
  const page = /^Page<(.+)>$/.exec(type);
  if (page) {
    return {
      type: "object",
      description: "One page of a list.",
      properties: {
        items: { type: "array", items: typeSchema(page[1]!, schemas) },
        next_cursor: {
          type: ["string", "null"],
          description: "Pass it as `?cursor=` to get the next page. Null on the last page.",
        },
      },
      required: ["items", "next_cursor"],
    };
  }
  if (type.endsWith("[]")) return { type: "array", items: typeSchema(type.slice(0, -2), schemas) };
  if (!schemas[type]) throw new Error(`packages/api/src/routes.ts names the type ${type}, which index.ts does not export.`);
  return { $ref: REF + type };
}

function content(c: RouteContent, schemas: Record<string, Schema>): Schema {
  const contentType = c.contentType ?? "application/json";
  const schema = c.type
    ? typeSchema(c.type, schemas)
    : contentType === "application/json"
      ? {}
      : { type: "string", format: "binary" };
  return { [contentType]: { schema } };
}

/** A stable, unique operation ID, such as get_mailboxes_by_mailbox_messages. */
function operationId(r: RouteDoc): string {
  const path = r.path
    .replace(/^\/v1\/?/, "")
    .replace(/:(\w+)/g, "by_$1")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
  return `${r.method.toLowerCase()}_${path || "root"}`;
}

function operation(r: RouteDoc, schemas: Record<string, Schema>): Schema {
  const pathParams = [...r.path.matchAll(/:(\w+)/g)].map(([, name]) => ({
    name,
    in: "path",
    required: true,
    description: r.params?.[name!] ?? PATH_PARAMS[name!],
    schema: { type: "string" },
  }));
  const queryParams = (r.query ?? []).map((q) => {
    const base: Schema = { type: q.type, ...(q.values ? { enum: [...q.values] } : {}) };
    return {
      name: q.name,
      in: "query",
      required: q.required ?? false,
      description: q.description,
      schema: q.repeated ? { type: "array", items: base } : base,
      ...(q.repeated ? { style: "form", explode: true } : {}),
    };
  });
  const headerParams = (r.headers ?? []).map((h) => ({
    name: h.name,
    in: "header",
    required: h.required ?? false,
    description: h.description,
    schema: { type: h.type, ...(h.values ? { enum: [...h.values] } : {}) },
  }));
  const parameters = [...pathParams, ...queryParams, ...headerParams];
  const success = (res: RouteResponse | undefined): [number, Schema] => {
    const status = res?.status ?? (res ? 200 : 204);
    if (!res) return [status, { description: "Done. No content." }];
    const headers = Object.entries(res.headers ?? {}).map(([name, description]) => [name, { description, schema: { type: "string" } }]);
    return [
      status,
      {
        description: res.description ?? (status === 201 ? "Created." : "OK."),
        ...(headers.length ? { headers: Object.fromEntries(headers) } : {}),
        // A WebSocket upgrade answers with no body.
        ...(status === 101 ? {} : { content: content(res, schemas) }),
      },
    ];
  };
  const body = r.body
    ? {
        requestBody: {
          required: !r.body.optional,
          description: r.body.description,
          content: Object.assign(content(r.body, schemas), ...(r.body.alternatives ?? []).map((alt) => content(alt, schemas))),
        },
      }
    : {};
  return {
    tags: [r.tag],
    summary: r.summary,
    operationId: operationId(r),
    description: [r.description, `**Who can call it:** ${ACCESS[r.access]}`].filter(Boolean).join("\n\n"),
    security: r.access === "none" ? [] : r.access === "user" ? [{ webInbox: [] }] : [{ apiKey: [] }],
    ...(parameters.length ? { parameters } : {}),
    ...body,
    responses: {
      ...Object.fromEntries([success(r.response), ...(r.others ?? []).map(success)]),
      default: {
        description: "An error, with an HTTP status that matches its code (see the introduction).",
        content: { "application/json": { schema: { $ref: `${REF}ApiErrorBody` } } },
      },
    },
  };
}

/**
 * The introduction: what the hand-written docs/api.md says about hostnames,
 * credentials, permissions and conventions, with its links made absolute.
 */
function introduction(apiDocPath: string): string {
  const doc = readFileSync(apiDocPath, "utf8");
  const start = doc.indexOf("## Hostnames and credentials");
  const end = doc.indexOf("\n## ", doc.indexOf("## Conventions"));
  const sections = start >= 0 && end > start ? doc.slice(start, end).trim() : "";
  const absolute = sections
    .replace(/\]\(\.\.\/([^)]+)\)/g, (_, path: string) => `](${DOCS_URL}../${path})`)
    .replace(/\]\((?!https?:|#)([^)]+)\)/g, (_, path: string) => `](${DOCS_URL}${path})`);
  return [
    "The HTTP API of this flaremail deployment, for your own programs. Send an API key as `Authorization: Bearer fmk_…` to this hostname. Create keys in the web inbox, under **Settings → API keys**.",
    absolute,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Keeps only the schemas that the paths use, and the ones those use. */
function reachable(paths: Schema, schemas: Record<string, Schema>): Record<string, Schema> {
  const keep: Record<string, Schema> = {};
  const visit = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string" && value.startsWith(REF)) {
        const name = value.slice(REF.length);
        if (!keep[name] && schemas[name]) {
          keep[name] = schemas[name];
          visit(schemas[name]);
        }
      } else visit(value);
    }
  };
  visit(paths);
  return Object.fromEntries(Object.entries(keep).sort(([a], [b]) => a.localeCompare(b)));
}

/** The OpenAPI 3.1 document for the public API: every route not marked internal. */
export function buildOpenApi(opts: { typesPath?: string; apiDocPath?: string } = {}): Schema {
  const schemas = typeSchemas(opts.typesPath);
  const routes = API_ROUTES.filter((r) => !r.internal);
  const paths: Record<string, Schema> = {};
  for (const r of routes) {
    const path = r.path.replace(/:(\w+)/g, "{$1}");
    paths[path] = { ...paths[path], [r.method.toLowerCase()]: operation(r, schemas) };
  }
  const used = new Set(routes.map((r) => r.tag));
  const version = (JSON.parse(readFileSync(new URL("package.json", API_DIR), "utf8")) as { version: string }).version;
  return {
    openapi: "3.1.0",
    info: { title: "flaremail API", version, description: introduction(opts.apiDocPath ?? API_DOC_PATH) },
    // Relative to where the document is served: the API hostname the reader opened.
    servers: [{ url: "/", description: "This deployment" }],
    security: [{ apiKey: [] }],
    tags: ROUTE_TAGS.filter((t) => used.has(t.name)),
    paths,
    components: {
      securitySchemes: {
        apiKey: {
          type: "http",
          scheme: "bearer",
          description:
            "An API key (`fmk_…`) from Settings → API keys in the web inbox, or a proxy token (`fmp_…`) from `POST /v1/sessions`. Only on the API hostname, not on the web inbox's.",
        },
        webInbox: {
          type: "apiKey",
          in: "cookie",
          name: "CF_Authorization",
          description: "Cloudflare Access's sign-in, which the web inbox's hostname uses. Your browser sends it there by itself.",
        },
      },
      schemas: reachable(paths, schemas),
    },
  };
}
