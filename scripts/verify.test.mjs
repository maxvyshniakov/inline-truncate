// .lanefather.toml (the pre-push hook) and verify.mjs (CI and the release gate)
// each list the verification steps. A step in one list only is a check one gate skips.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildSteps } from "./verify.mjs";

/** Bun reads TOML; Node does not. */
function readToml(file) {
  const code = 'console.log(JSON.stringify(Bun.TOML.parse(await Bun.file(process.argv[1]).text())))';
  return JSON.parse(execFileSync("bun", ["-e", code, file], { encoding: "utf8" }));
}

/** Steps as `{ name, command }` in name order: Lanefather orders its steps by `needs`. */
const byName = (steps) => steps.toSorted((a, b) => a.name.localeCompare(b.name));
const hookSteps = (toml) => byName(toml.checks.steps.map(({ name, command }) => ({ name, command })));
const gateSteps = (options) =>
  byName(buildSteps(options).map(({ name, command: [file, args] }) => ({ name, command: [file, ...args] })));

// The only difference allowed: what `verify --release` adds to a step both lists have (docs/agents/checks.md).
const RELEASE_ARGUMENTS = {
  changelog: ["--", "--release"],
  "test-hygiene": ["--", "--warn-lowered"],
};

/** Each `needs` entry of a hook step that verify, which runs its steps in list order, does not run before that step. */
function unmetNeeds(toml) {
  const order = buildSteps().map(({ name }) => name);
  return toml.checks.steps.flatMap(({ name, needs = [] }) =>
    needs.filter((need) => !order.slice(0, Math.max(order.indexOf(name), 0)).includes(need)).map((need) => ({ name, need })),
  );
}

const lanefather = readToml(fileURLToPath(new URL("../.lanefather.toml", import.meta.url)));

test("the pre-push hook and verify run the same steps", () => {
  assert.deepEqual(gateSteps(), hookSteps(lanefather));
});

test("verify runs each step after the steps it needs", () => {
  assert.deepEqual(unmetNeeds(lanefather), []);
});

test("--release adds only the documented arguments to those steps", () => {
  const names = new Set(lanefather.checks.steps.map(({ name }) => name));
  assert.deepEqual(Object.keys(RELEASE_ARGUMENTS).filter((name) => !names.has(name)), []);
  assert.deepEqual(
    gateSteps({ release: true }),
    hookSteps(lanefather).map(({ name, command }) => ({ name, command: [...command, ...(RELEASE_ARGUMENTS[name] ?? [])] })),
  );
});
