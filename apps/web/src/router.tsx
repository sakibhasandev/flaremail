import { QueryCache, QueryClient } from "@tanstack/react-query";
import { createRouter } from "@tanstack/react-router";
import { routeTree } from "./routeTree.gen";
import { ApiError } from "./lib/api";
import { onQueryError } from "./lib/persist";
import { Loading } from "./components/ui";

export const queryClient = new QueryClient({
  queryCache: new QueryCache({ onError: onQueryError }),
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      // A list opened earlier shows at once when it is opened again, and refreshes behind it.
      // Kept a day, which also keeps it in this browser's copy (lib/persist.ts).
      gcTime: 24 * 60 * 60_000,
      // Client errors will not fix themselves on retry.
      retry: (count, err) => !(err instanceof ApiError && err.status >= 400 && err.status < 500) && count < 2,
      refetchOnWindowFocus: true,
    },
  },
});

// A folder's slug "label/City Bank" is one route segment, so the router writes it as
// "label%2FCity%20Bank". The address bar shows it as Gmail does: /mbx_…/label/City+Bank, with
// a "/" inside the name kept as %2F (label/Projects%2F2026). The name is percent-encoded,
// so a "+" in it is %2B and a literal "+" always stands for a space.
const LABEL_PUBLIC = /^(\/mbx_[^/]+\/)label\/([^/]+)/;
const LABEL_ROUTED = /^(\/mbx_[^/]+\/)label%2F([^/]+)/i;

export const router = createRouter({
  routeTree,
  rewrite: {
    input: ({ url }) => {
      url.pathname = url.pathname.replace(LABEL_PUBLIC, (_, head: string, name: string) => `${head}label%2F${name.replaceAll("+", "%20")}`);
      return url;
    },
    output: ({ url }) => {
      url.pathname = url.pathname.replace(LABEL_ROUTED, (_, head: string, name: string) => `${head}label/${name.replaceAll("%20", "+")}`);
      return url;
    },
  },
  context: { queryClient },
  defaultPreload: "intent",
  // Query owns caching; the router always asks it.
  defaultPreloadStaleTime: 0,
  defaultPendingComponent: () => <Loading />,
  scrollRestoration: true,
});

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
