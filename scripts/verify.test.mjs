// .lanefather.toml (the pre-push hook) and verify.mjs (CI and the release gate)
// each list the verification steps. A step in one list only is a check one gate skips.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildSteps } from "./verify.mjs";

const root = new URL("../", import.meta.url);
const rootPath = fileURLToPath(root);

/** Bun reads TOML; Node does not. It also reads the bunfig.toml of its working directory. */
function readToml(file) {
  const code = 'console.log(JSON.stringify(Bun.TOML.parse(await Bun.file(process.argv[1]).text())))';
  return JSON.parse(execFileSync("bun", ["-e", code, file], { cwd: root, encoding: "utf8" }));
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

const { scripts } = JSON.parse(readFileSync(new URL("package.json", root), "utf8"));

/** What `bun run typecheck` compiles: the files of every config its command names, as repository paths. */
function typecheckedFiles() {
  const configs = [...scripts.typecheck.matchAll(/\btsc\b[^&]*? -p (\S+)/g)].map(([, config]) => config);
  return configs.flatMap((config) => {
    const shown = execFileSync("node_modules/.bin/tsc", ["--showConfig", "-p", config], { cwd: root, encoding: "utf8" });
    return JSON.parse(shown).files.map((file) => file.replace(/^\.\//, ""));
  });
}

/** Git's `*` crosses directories, so these match at any depth. */
const TYPESCRIPT_IN_SCRIPTS = ["scripts/*.ts", "scripts/*.tsx", "scripts/*.mts", "scripts/*.cts"];

/**
 * The files matching Git pathspecs in the working tree, where tsc and the test runners expand their globs too: new
 * files count before `git add`, deleted ones do not.
 */
const filesInTree = (...pathspecs) =>
  execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspecs], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => file && existsSync(new URL(file, root)));

const shellOutput = (command) =>
  execFileSync("sh", ["-c", command], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, PATH: [path.join(rootPath, "node_modules/.bin"), process.env.PATH].join(path.delimiter) },
  });

/**
 * The test files a package script runs, as repository paths. The shell expands the arguments as it does for the script;
 * `node --test` then expands the globs left in them, and Vitest lists the tests its config and `-t` select. It has to
 * load the files for that: a static parse misses the tests `oracleProperty` registers.
 */
function testFilesRunBy(script) {
  return script.split(" && ").flatMap((command) => {
    if (command.startsWith("node --test ")) {
      const args = shellOutput(command.replace("node --test", "printf -- '%s\\n'")).split("\n").filter(Boolean);
      const options = args.filter((arg) => arg.startsWith("-"));
      assert.deepEqual(options, [], `an option can change which tests run: ${command}`);
      return globSync(args, { cwd: rootPath });
    }
    assert.match(command, /^(\w+=\S+ )*vitest .*\brun\b/, `unknown test runner: ${command}`);
    const tests = JSON.parse(shellOutput(command.replace(/\brun\b/, "list --json --no-static-parse")));
    return [...new Set(tests.map(({ file }) => path.relative(rootPath, file)))];
  });
}

/** Names that say "test", those no runner here takes included: such a file must fail the check, not be skipped. */
const isTestFile = (file) =>
  /\.(test|spec)\.[cm]?[jt]sx?$/.test(file) || /^scripts\/(.*\/)?test-[^/]*\.[cm]?[jt]sx?$/.test(file);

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

test("typecheck covers every TypeScript file under scripts/", () => {
  const checked = new Set(typecheckedFiles());
  assert.deepEqual(filesInTree(...TYPESCRIPT_IN_SCRIPTS).filter((file) => !checked.has(file)), []);
});

test("the test and oracle steps run every test file under src/ and scripts/", () => {
  const run = new Set([scripts.test, scripts["test:oracles"]].flatMap(testFilesRunBy));
  const testFiles = filesInTree("src", "scripts").filter(isTestFile);
  assert.deepEqual(testFiles.filter((file) => !run.has(file)), []);
});
