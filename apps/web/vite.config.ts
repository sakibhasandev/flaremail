import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import { proxySource } from "./proxy-source";
import { githubCopyFile } from "./github-copy";

// In development the web inbox runs on Vite and the API on `wrangler dev`
// (port 8787, started with WEB_HOSTNAME=localhost). The Worker refuses
// requests whose Origin is not its own, so the proxy rewrites it.
const WORKER = process.env.FLAREMAIL_DEV_WORKER ?? "http://localhost:8787";

export default defineConfig({
  // proxySource packs apps/proxy into the build, for the proxy's install script.
  // githubCopyFile records which copy of flaremail on GitHub the build is from.
  plugins: [tanstackRouter({ target: "react", autoCodeSplitting: true }), react(), tailwindcss(), proxySource(), githubCopyFile()],
  server: {
    port: 5173,
    proxy: {
      "/v1": {
        target: WORKER,
        changeOrigin: true,
        ws: true,
        configure: (proxy) => {
          proxy.on("proxyReq", (req) => req.setHeader("origin", WORKER));
          proxy.on("proxyReqWs", (req) => req.setHeader("origin", WORKER));
        },
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
