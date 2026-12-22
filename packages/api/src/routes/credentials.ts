// Endpoints: app passwords and API keys.

import { WEB_ONLY } from "./shared";
import type { RouteDoc } from "./types";

export const CREDENTIAL_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/app-passwords",
    tag: "Credentials",
    summary: "List app passwords",
    description: `The signed-in person's own app passwords, newest first, in one page. ${WEB_ONLY}`,
    access: "user",
    response: { type: "Page<AppPassword>" },
  },
  {
    method: "POST",
    path: "/v1/app-passwords",
    tag: "Credentials",
    summary: "Create an app password",
    description: `For a mailbox the signed-in person can open (\`403\` otherwise). A mail app signs in through the proxy with one of the mailbox's addresses and this password. The password is shown once, in this response. ${WEB_ONLY}`,
    access: "user",
    body: { type: "CreateAppPasswordRequest" },
    response: { type: "CreateAppPasswordResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/app-passwords/:id",
    tag: "Credentials",
    summary: "Revoke an app password",
    description: `Deletes one of the signed-in person's app passwords; the owner can delete anyone's. Proxy tokens issued with it stop working at once. ${WEB_ONLY}`,
    access: "user",
    params: { id: "An app password ID (`apw_…`)." },
  },
  {
    method: "GET",
    path: "/v1/api-keys",
    tag: "Credentials",
    summary: "List API keys",
    description: `The API keys and AI agent keys the signed-in person made, newest first, in one page; the owner sees every key. ${WEB_ONLY}`,
    access: "user",
    response: { type: "Page<ApiKey>" },
  },
  {
    method: "POST",
    path: "/v1/api-keys",
    tag: "Credentials",
    summary: "Create an API key",
    description: `A person can create keys only for mailboxes they can open or manage, domains they administer, or the whole deployment if they are the owner. \`scope_id\` is a mailbox ID, or a domain ID or name; a \`deployment\` key has none. A key acts for the person who made it, and stops working when they lose the access it gives. The key is shown once, in this response.\n\nWith \`kind: "mcp"\` it is an AI agent's key, for the MCP server at \`/mcp\` on the API hostname, and works nowhere else. It opens one mailbox (\`scope_type: "mailbox"\`) and needs \`read\`; \`manage\` adds marking, moving and drafting, and \`send\` adds sending. Only the owner, or an administrator of every domain the mailbox has an address on, can make one (\`403\` otherwise), and it stops working when its maker no longer administers the mailbox. ${WEB_ONLY}`,
    access: "user",
    body: { type: "CreateApiKeyRequest" },
    response: { type: "CreateApiKeyResponse", status: 201 },
  },
  {
    method: "DELETE",
    path: "/v1/api-keys/:id",
    tag: "Credentials",
    summary: "Revoke an API key",
    description: `Deletes a key the signed-in person made; the owner can delete any. ${WEB_ONLY}`,
    access: "user",
    params: { id: "An API key ID (`key_…`)." },
  },

];
