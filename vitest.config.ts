import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.test.{ts,tsx}", "scripts/**/*.test.{ts,tsx,mts,cts}"],
    // Their own step: bun run test:oracles (vitest.oracles.config.ts).
    exclude: [...configDefaults.exclude, "src/**/oracles/**"],
    environment: "happy-dom",
    setupFiles: ["./src/test-setup.ts"],
  },
});
