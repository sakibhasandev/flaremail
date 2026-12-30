// What several endpoints describe the same way.

import type { RouteQueryParam } from "./types";

// Path parameters that name something more specific than PATH_PARAMS says.
export const MESSAGE_ID = { id: "A message ID (`msg_…`)." };
export const FILTER_ID = { id: "A filter ID (`flt_…`)." };
export const IMPORT_ID = { id: "An import ID (`imp_…`)." };
export const DOMAIN_ID_OR_NAME = { domain: "A domain ID (`dom_…`), or the domain's name, such as `example.com`." };
export const ADDRESS_ID_OR_ADDRESS = { address: "An address ID (`adr_…`), or the address itself, such as `sales@example.com`." };

export const LIMIT: RouteQueryParam = { name: "limit", type: "integer", description: "How many items a page holds. Default 50, at most 500." };
export const CURSOR: RouteQueryParam = { name: "cursor", type: "string", description: "The previous page's `next_cursor`, to get the next page." };

/** Said on each endpoint that API keys and proxy tokens cannot call. */
export const WEB_ONLY = "Web inbox only: API keys and proxy tokens get `403`.";
