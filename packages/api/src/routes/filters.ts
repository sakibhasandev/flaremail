// Endpoints: filters.

import { FILTER_ID } from "./shared";
import type { RouteDoc } from "./types";

export const FILTER_ROUTES: readonly RouteDoc[] = [
  {
    method: "GET",
    path: "/v1/mailboxes/:mailbox/filters",
    tag: "Filters",
    summary: "List filters",
    description: "Every filter, in the order they apply, in one page.",
    access: "read",
    response: { type: "Page<FilterRule>" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/filters",
    tag: "Filters",
    summary: "Create a filter",
    description:
      "Applies to mail that arrives from now on; use Apply a filter for mail already there. It goes last in the list. `400` when it has no condition or no action, for a field it does not know, and for a folder other than Archive, Trash or one the person made. `409` when the mailbox has 200 filters.",
    access: "manage",
    body: { type: "CreateFilterRequest" },
    response: { type: "FilterRule", status: 201 },
  },
  {
    method: "PATCH",
    path: "/v1/mailboxes/:mailbox/filters/:id",
    tag: "Filters",
    summary: "Change or move a filter",
    description: "`conditions` and `actions` are each replaced whole. `position` moves the filter in the list, from 0.",
    access: "manage",
    params: FILTER_ID,
    body: { type: "UpdateFilterRequest" },
    response: { type: "FilterRule" },
  },
  {
    method: "DELETE",
    path: "/v1/mailboxes/:mailbox/filters/:id",
    tag: "Filters",
    summary: "Delete a filter",
    description: "Mail it was applied to stays as it is.",
    access: "manage",
    params: FILTER_ID,
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/filters/matches",
    tag: "Filters",
    summary: "Count the mail that conditions match",
    description: "How many messages in the Inbox and Archive a filter with these conditions would apply to. Changes nothing.",
    access: "read",
    body: { type: "FilterMatchesRequest" },
    response: { type: "FilterMatches" },
  },
  {
    method: "POST",
    path: "/v1/mailboxes/:mailbox/filters/:id/apply",
    tag: "Filters",
    summary: "Apply a filter to mail already there",
    description:
      "Does what the filter says with every message in the Inbox and Archive that matches. Mail filed in other folders is left alone. It works in steps, each its own change. `409` when the filter's folder no longer exists.",
    access: "manage",
    params: FILTER_ID,
    response: { type: "ApplyFilterResult" },
  },
];
