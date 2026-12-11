// The API reference at /docs/: Scalar's viewer over openapi.json, which the
// build writes next to this page (vite.docs.config.ts).
//
// Nothing here may reach a third party: requests made with "Test request"
// carry the reader's API key. So telemetry, Scalar's fonts, its AI agent and
// its request proxy are off, and the page's Content-Security-Policy
// (connect-src 'self', set by the Worker) blocks anything this configuration
// misses.

import { createApiReference } from "@scalar/api-reference";
import "@scalar/api-reference/style.css";
import "./page.css";

createApiReference("#api-reference", {
  url: new URL("openapi.json", document.baseURI).href,
  telemetry: false,
  withDefaultFonts: false,
  hideClientButton: true,
  showDeveloperTools: "never",
  persistAuth: false,
  documentDownloadType: "json",
  // Left unset, Scalar sends requests to other origins through proxy.scalar.com.
  // The API is on this page's origin, so requests go to it directly.
  proxyUrl: "",
  agent: { disabled: true },
  metaData: { title: "flaremail API" },
});
