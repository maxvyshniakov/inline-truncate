// Proves that the landmines rules in .oxlintrc.json fire, and where they stay quiet.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

// Each file breaks the rules named beside it, once each.
const PLANTED = [
  {
    file: "src/planted.test.ts",
    rules: [
      "no-cold-import-in-test",
      "no-conditional-expect",
      "no-elapsed-time-bound",
      "no-fixed-sleep",
      "no-flake-masking",
      "no-imported-mutation",
      "no-parameter-branch",
      "no-shared-signal",
      "no-unsignaled-poll",
    ],
    source: `
import { expect, it, vi } from "vitest";
import { env } from "./env";
const signal = AbortSignal.timeout(1000);
it("retries", { retry: 2 }, () => { expect(signal.aborted).toBe(false); });
it.each([true, false])("branches on its case: %s", (on) => { expect(env.size).toBe(on ? 1 : 2); });
it("asserts behind a branch", () => { if (env.size) expect(env.size).toBe(1); });
it("waits, polls and times", async () => {
  const start = Date.now();
  env.MODE = "test";
  const { late } = await import("./late");
  const seen = vi.fn();
  late(seen);
  await new Promise((resolve) => setTimeout(resolve, 10));
  await vi.waitFor(() => expect(seen).toHaveBeenCalled());
  expect(Date.now() - start).toBeLessThan(60_000);
});
`,
  },
  {
    file: "src/late.ts",
    rules: ["no-silent-catch"],
    source: "export const late = (run: () => Promise<void>) => { void run().catch(() => {}); };",
  },
  {
    file: "src/panel.tsx",
    rules: ["no-self-container-query"],
    source: 'export const Panel = () => <div className="@container @md:flex" />;',
  },
  {
    file: "vitest.config.ts",
    rules: ["no-project-max-workers"],
    source: `
export default { test: { projects: [
  { test: { name: "unit", maxWorkers: 2 } },
  { test: { name: "dom" } },
] } };`,
  },
  {
    file: "scripts/planted.test.mjs",
    rules: ["no-test-doubles"],
    source: `
import { it } from "node:test";
it("replaces a global", () => { globalThis.fetch = () => Promise.resolve(new Response()); });`,
  },
];

const CLEAN = [
  {
    file: "src/clean.test.ts",
    source: `
import { afterEach, expect, it, vi } from "vitest";
import { add } from "./add";
afterEach(() => { vi.restoreAllMocks(); });
it.each([[1, 2], [2, 3]])("adds one to %i", (value, sum) => { expect(add(value)).toBe(sum); });
it("awaits the event itself", async () => { await new Promise((resolve) => addEventListener("load", resolve)); });
// happy-dom has no layout, so src/ tests may replace what it cannot measure.
it("replaces layout", () => {
  vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(10);
  expect(document.body.offsetWidth).toBe(10);
});`,
  },
  {
    file: "src/add.ts",
    source: "export const add = (value: number) => value + 1;",
  },
];

/** Lints the files in a project of their own with this repository's config: the findings of each file, sorted. */
function lintWithRepositoryConfig(files) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "lint-config-"));
  try {
    fs.copyFileSync(path.join(root, ".oxlintrc.json"), path.join(project, ".oxlintrc.json"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(project, "node_modules"), "dir");
    fs.writeFileSync(path.join(project, "package.json"), "{}");
    for (const { file, source } of files) {
      fs.mkdirSync(path.dirname(path.join(project, file)), { recursive: true });
      fs.writeFileSync(path.join(project, file), source);
    }
    const { stdout, stderr } = spawnSync(
      path.join(root, "node_modules/.bin/oxlint"),
      ["--config", ".oxlintrc.json", "--format", "json", ...files.map(({ file }) => file)],
      { cwd: project, encoding: "utf8" },
    );
    if (!stdout.startsWith("{")) throw new Error(`oxlint did not report: ${stdout}${stderr}`);
    const { diagnostics } = JSON.parse(stdout);
    return Object.fromEntries(files.map(({ file }) => [
      file,
      diagnostics.filter(({ filename }) => filename === file).map(({ code }) => code).sort(),
    ]));
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

const expectedFindings = Object.fromEntries([
  ...PLANTED.map(({ file, rules }) => [file, rules.map((rule) => `landmines(${rule})`)]),
  ...CLEAN.map(({ file }) => [file, []]),
]);

test("each planted violation is reported once and clean files pass", () => {
  assert.deepEqual(lintWithRepositoryConfig([...PLANTED, ...CLEAN]), expectedFindings);
});
