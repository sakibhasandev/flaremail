// Endpoints: the people who can sign in.

import type { RouteDoc } from "./types";

export const PEOPLE_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/users",
    tag: "Users",
    summary: "List people",
    description: "The people who can sign in to the web inbox, with their role, mailboxes and domains, in one page.",
    access: "owner",
    response: { type: "Page<User>" },
  },
  {
    method: "POST",
    path: "/v1/users",
    tag: "Users",
    summary: "Add a person",
    description:
      "They sign in to the web inbox with `email`. `role` is `owner`, `domain_admin` or `member`; `mailbox_ids` are the mailboxes they can open, and `domain_ids` the domains a `domain_admin` administers, by ID or name. `409` when they are already a user. When setup created the Access application, its policy is updated too.",
    access: "owner",
    body: { type: "CreateUserRequest" },
    response: { type: "User", status: 201 },
  },
  {
    method: "PATCH",
    path: "/v1/users/:user",
    tag: "Users",
    summary: "Update a person",
    description:
      "Changes their role, mailboxes or domains; each list given replaces the old one. Someone who stops being a `domain_admin` loses their domains. `409` when it would leave the deployment without an owner.",
    access: "owner",
    body: { type: "UpdateUserRequest" },
    response: { type: "User" },
  },
  {
    method: "DELETE",
    path: "/v1/users/:user",
    tag: "Users",
    summary: "Remove a person",
    description:
      "Their app passwords, and the API keys and webhooks they made, stop working. `409` for yourself, or for the last owner. When setup created the Access application, its policy is updated too.",
    access: "owner",
  },

];
