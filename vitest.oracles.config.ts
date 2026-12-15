import { defineConfig } from "vitest/config";

// Oracle suites over the DOM-free search core (docs/agents/checks.md).
export default defineConfig({
  test: {
    include: ["src/**/oracles/*.oracle.test.ts"],
    environment: "node",
  },
});
