import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { queryClient, router } from "./router";
import { Tooltip } from "@base-ui/react/tooltip";
import { ConfirmProvider, ToastProvider } from "./components/ui";
import { applyLook } from "./lib/display";
import { reloadForNewBuild } from "./lib/newBuild";
import { openMailCache } from "./lib/persist";
import "./index.css";

applyLook();

// A split-off file of the page's code failed to load, as after a deploy: get the new build.
// The error still reaches the page, which shows a spinner while the reload happens.
window.addEventListener("vite:preloadError", () => reloadForNewBuild());

// The mail this browser kept fills the cache before the first render, so the inbox shows it at
// once and the router's loaders find it there, rather than each waiting on the server.
await openMailCache(queryClient);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <Tooltip.Provider delay={500}>
          <ConfirmProvider>
            <RouterProvider router={router} />
          </ConfirmProvider>
        </Tooltip.Provider>
      </ToastProvider>
    </QueryClientProvider>
  </StrictMode>,
);
