import { defineConfig, type Plugin } from "vite";
import { buildOpenApi } from "./docs/openapi";

// The API reference, built after the inbox into dist/docs/ and served at /docs/.
// It is a page of its own, so the API hostname can serve it without the inbox.

function openApiDocument(): Plugin {
  const json = () => JSON.stringify(buildOpenApi(), null, 2);
  return {
    name: "flaremail-openapi",
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "openapi.json", source: json() });
    },
    configureServer(server) {
      server.middlewares.use("/docs/openapi.json", (_req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(json());
      });
    },
  };
}

export default defineConfig({
  root: "docs",
  base: "/docs/",
  publicDir: false,
  plugins: [openApiDocument()],
  build: {
    outDir: "../dist/docs",
    emptyOutDir: true,
    sourcemap: false,
  },
});
