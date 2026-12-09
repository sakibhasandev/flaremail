import { defineConfig } from "vitest/config";

// Unit tests of the inbox's own logic. They run in Node, without the build's plugins:
// the router plugin would write routeTree.gen.ts again.
export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "docs/**/*.test.ts", "*.test.ts"],
  },
});
