// Proves that the landmines rules in .oxlintrc.json fire, and where they stay quiet.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** Every landmines setting in .oxlintrc.json, its overrides included. */
const { rules, overrides } = JSON.parse(fs.readFileSync(path.join(root, ".oxlintrc.json"), "utf8"));
const settings = [{ rules }, ...overrides]
  .flatMap((scope) => Object.entries(scope.rules))
  .filter(([name]) => name.startsWith("landmines/"))
  .map(([name, setting]) => {
    const [severity, options] = [setting].flat();
    return { rule: name.slice("landmines/".length), severity, allow: options?.allow ?? {} };
  });

// Each file breaks the rules named beside it, once each.
const PLANTED = [
  {
    file: "src/planted.test.ts",
    rules: [
      "no-cold-import-in-test",
      "no-cold-start-in-test",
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
import { spawnSync } from "node:child_process";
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
it("starts a process", () => { expect(spawnSync("true").status).toBe(0); });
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
  {
    file: "scripts/planted.fixture.mjs",
    rules: ["no-test-doubles"],
    source: "globalThis.fetch = () => Promise.resolve(new Response());",
  },
  {
    file: "src/oracles/planted.oracle.test.ts",
    rules: ["no-test-doubles"],
    source: "globalThis.fetch = () => Promise.resolve(new Response());",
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
  {
    // The script tests exist to start processes.
    file: "scripts/clean.test.mjs",
    source: `
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
it("starts a process", () => { assert.equal(spawnSync("true").status, 0); });`,
  },
];

// The files .oxlintrc.json gives an `allow` count, each with one violation of the rule it allows.
const ALLOWED = [
  {
    file: "scripts/a11y/pointer.mjs",
    rule: "no-fixed-sleep",
    violation: "await page.waitForTimeout(800);",
  },
  {
    file: "src/oracles/scheduler.oracle.test.ts",
    rule: "no-test-doubles",
    violation: "globalThis.fetch = () => Promise.resolve(new Response());",
  },
];

const allowedCount = ({ rule, file }) => settings.find((setting) => setting.rule === rule && file in setting.allow)?.allow[file] ?? 0;

/** The allowed files, each with `extra` violations more than its count. */
const allowedFiles = (extra) =>
  ALLOWED.map((entry) => ({
    file: entry.file,
    source: Array(allowedCount(entry) + extra).fill(entry.violation).join("\n"),
  }));

/**
 * Lints the files in a project of their own with this repository's config: the findings of each file, sorted.
 * A finding outside those files gets a key of its own.
 */
function lintWithRepositoryConfig(files) {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), "lint-config-"));
  try {
    fs.copyFileSync(path.join(root, ".oxlintrc.json"), path.join(project, ".oxlintrc.json"));
    fs.symlinkSync(path.join(root, "node_modules"), path.join(project, "node_modules"), "dir");
    fs.writeFileSync(path.join(project, "package.json"), "{}");
    // landmines takes the nearest .git as the project root: without one, a TMPDIR inside tests/ makes every file a test.
    fs.writeFileSync(path.join(project, ".git"), "");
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
    const findings = Object.fromEntries(files.map(({ file }) => [file, []]));
    for (const { filename, code } of diagnostics) (findings[filename] ??= []).push(code);
    for (const codes of Object.values(findings)) codes.sort();
    return findings;
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

const codes = (names) => names.map((rule) => `landmines(${rule})`).sort();
const allowEntries = (entries) => entries.map(({ rule, file }) => `${rule} ${file}`).sort();

const enabledRules = [...new Set(settings.filter(({ severity }) => severity !== "off").map(({ rule }) => rule))].sort();
const plantedRules = [...new Set(PLANTED.flatMap((planted) => planted.rules))].sort();
const configuredAllowances = allowEntries(
  settings.flatMap(({ rule, allow }) => Object.keys(allow).map((file) => ({ rule, file }))),
);

const expectedFindings = Object.fromEntries([
  ...PLANTED.map((planted) => [planted.file, codes(planted.rules)]),
  ...[...CLEAN, ...ALLOWED].map(({ file }) => [file, []]),
]);
const expectedExcess = Object.fromEntries(
  ALLOWED.map((entry) => [entry.file, codes(Array(allowedCount(entry) + 1).fill(entry.rule))]),
);

test("every enabled landmines rule and every allowed file has a planted violation", () => {
  assert.deepEqual(plantedRules, enabledRules);
  assert.deepEqual(allowEntries(ALLOWED), configuredAllowances);
});

test("each planted violation is reported once; clean files and files at their allowed count pass", () => {
  assert.deepEqual(lintWithRepositoryConfig([...PLANTED, ...CLEAN, ...allowedFiles(0)]), expectedFindings);
});

test("one violation above the allowed count fails", () => {
  assert.deepEqual(lintWithRepositoryConfig(allowedFiles(1)), expectedExcess);
});
