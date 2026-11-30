import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { nextVersion, parseChangelog } from "@maxvyshniakov/package-kit/changelog";
import {
  dependency,
  describePlan,
  planDependencyUpdate,
  planUpdate,
  readRegistry,
  releaseUpdate,
} from "./update.mjs";

const repositoryRoot = fileURLToPath(new URL("../..", import.meta.url));
const manifest = (range = "^0.6.0", version = "0.6.3") => ({
  name: "inline-truncate",
  version,
  dependencies: {
    cn: "^0.5.2",
    [dependency]: range,
  },
});
const changelog = "# inline-truncate Changelog\n\n## Unreleased\n\n## 0.6.3 - 2026-11-29\n\n### Fixed\n\n- Previous release.\n";
const registryEntry = (version, name = dependency) => ({
  name,
  "dist-tags": { latest: version },
  versions: { [version]: { name, version } },
});

test("no-op when current inline-measure version is already adopted", () => {
  assert.equal(planUpdate(manifest("^0.6.0"), registryEntry("0.6.0")), null);
  const files = {
    "package.json": `${JSON.stringify(manifest("^0.6.0"), null, 2)}\n`,
    "CHANGELOG.md": changelog,
  };
  const plan = planDependencyUpdate(file => files[file], registryEntry("0.6.0"), "2026-11-30");
  assert.equal(plan.update, null);
  assert.deepEqual(plan.files, {});
  assert.match(describePlan(plan), /already current/);
});

test("patch within caret range updates range and plans a patch release", () => {
  const update = planUpdate(manifest("^0.6.0"), registryEntry("0.6.2"));
  assert.deepEqual(update, {
    name: dependency,
    from: "0.6.0",
    range: "^0.6.0",
    newRange: "^0.6.2",
    version: "0.6.2",
    compatible: true,
  });
  const release = releaseUpdate(manifest("^0.6.0", "0.6.3"), changelog, update, "2026-11-30");
  assert.equal(release.level, "patch");
  assert.equal(release.version, "0.6.4");
  const parsed = parseChangelog(release.changelog);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.unreleased, "");
  assert.equal(parsed.releases[0].version, "0.6.4");
  assert.match(parsed.releases[0].body, /### Changed\n\n- Update inline-measure from \^0\.6\.0 to \^0\.6\.2\./);
});

test("minor across 0.x breaking range plans a minor release before 1.0 and major after 1.0", () => {
  const update = planUpdate(manifest("^0.6.0"), registryEntry("0.7.0"));
  assert.equal(update.compatible, false);
  assert.equal(update.newRange, "^0.7.0");

  const preOne = releaseUpdate(manifest("^0.6.0", "0.6.3"), changelog, update, "2026-11-30");
  assert.equal(preOne.level, "minor");
  assert.equal(preOne.version, "0.7.0");
  const parsed = parseChangelog(preOne.changelog);
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.unreleased, "");
  assert.match(parsed.releases[0].body, /### Breaking\n\n- Breaking: update inline-measure from \^0\.6\.0 to \^0\.7\.0\.\n {2}No transition period: /);

  const postOne = releaseUpdate(
    manifest("^0.6.0", "1.2.0"),
    changelog.replace("0.6.3", "1.2.0"),
    update,
    "2026-11-30",
  );
  assert.equal(postOne.level, "major");
  assert.equal(postOne.version, "2.0.0");
});

test("downgrades, prereleases, missing versions, name mismatches, and unreleased changelogs are refused", () => {
  assert.throws(() => planUpdate(manifest("^0.6.1"), registryEntry("0.6.0")), /downgrade/);
  assert.throws(() => planUpdate(manifest("^0.6.0"), registryEntry("0.7.0-beta.1")), /Not a release version/);
  const missing = registryEntry("0.6.1");
  missing.versions = {};
  assert.throws(() => planUpdate(manifest("^0.6.0"), missing), /does not serve/);
  assert.throws(() => planUpdate(manifest("^0.6.0"), registryEntry("0.6.1", "other-pkg")), /name mismatch/);
  const update = planUpdate(manifest("^0.6.0"), registryEntry("0.6.1"));
  assert.throws(
    () => releaseUpdate(manifest("^0.6.0"), changelog.replace("## Unreleased", "## Unreleased\n\n### Changed\n\n- Manual change."), update, "2026-11-30"),
    /Expected a released/,
  );
});

test("dry-run plans files and CLI --dry-run does not mutate tracked files", () => {
  const read = file => fs.readFileSync(path.join(repositoryRoot, file), "utf8");
  const tracked = ["package.json", "bun.lock", "CHANGELOG.md"];
  const before = Object.fromEntries(tracked.map(file => [file, read(file)]));
  const currentManifest = JSON.parse(before["package.json"]);
  const [major, minor] = currentManifest.dependencies[dependency].slice(1).split(".").map(Number);
  const newer = `${major}.${minor + 1}.0`;
  const releasedChangelog = changelog.replace("0.6.3", currentManifest.version);
  const readFixture = file => (file === "CHANGELOG.md" ? releasedChangelog : read(file));

  const plan = planDependencyUpdate(readFixture, registryEntry(newer), "2026-11-30");
  assert.equal(plan.level, "minor");
  assert.equal(plan.version, nextVersion(currentManifest.version, "minor"));
  assert.equal(JSON.parse(plan.files["package.json"]).dependencies[dependency], `^${newer}`);
  assert.equal(JSON.parse(plan.files["package.json"]).version, plan.version);
  assert.match(describePlan(plan), new RegExp(`inline-measure: ${major}\\.${minor}\\.\\d+ → ${newer}, range \\^${major}\\.${minor}\\.\\d+ → \\^${newer} \\(incompatible\\)`));
  assert.match(describePlan(plan), new RegExp(`inline-truncate ${currentManifest.version} → ${plan.version} \\(minor\\)`));

  for (const file of tracked) {
    assert.equal(read(file), before[file], `${file} changed during planDependencyUpdate`);
  }

  // Also test the CLI entrypoint with --dry-run against an isolated temp repo and mock registry.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "deps-dry-run-"));
  try {
    const pkgPath = path.join(directory, "package.json");
    const clPath = path.join(directory, "CHANGELOG.md");
    fs.writeFileSync(pkgPath, `${JSON.stringify(manifest("^0.6.0", "0.6.3"), null, 2)}\n`);
    fs.writeFileSync(clPath, changelog);
    const pkgBefore = fs.readFileSync(pkgPath, "utf8");
    const clBefore = fs.readFileSync(clPath, "utf8");
    const script = fileURLToPath(new URL("./update.mjs", import.meta.url));
    const run = spawnSync(process.execPath, [script, "--dry-run"], {
      cwd: directory,
      env: {
        ...process.env,
        DEPS_UPDATE_ROOT: directory,
        DEPS_UPDATE_METADATA_JSON: JSON.stringify(registryEntry("0.7.0")),
        DEPS_UPDATE_DATE: "2026-11-30",
      },
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stdout, /Dry run, nothing written:/);
    assert.match(run.stdout, /inline-measure: 0\.6\.0 → 0\.7\.0/);
    assert.match(run.stdout, /inline-truncate 0\.6\.3 → 0\.7\.0 \(minor\)/);
    assert.equal(fs.readFileSync(pkgPath, "utf8"), pkgBefore);
    assert.equal(fs.readFileSync(clPath, "utf8"), clBefore);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test("readRegistry fetches npmjs.org without a token and fails on non-OK status", async () => {
  const requests = [];
  const fetcher = async (url, init) => {
    requests.push([url, Boolean(init?.signal)]);
    return { ok: true, json: async () => registryEntry("0.6.0") };
  };
  const data = await readRegistry(dependency, fetcher);
  assert.equal(data.name, dependency);
  assert.deepEqual(requests, [["https://registry.npmjs.org/inline-measure", true]]);
  await assert.rejects(readRegistry(dependency, async () => ({ ok: false, status: 503 })), /503/);
});

test("promotion fast-forwards main and dev, dispatches release-npm, and aborts cleanly on concurrent main", () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "deps-promotion-"));
  try {
    const remote = path.join(directory, "remote.git");
    const checkout = path.join(directory, "checkout");
    const bin = path.join(directory, "bin");
    fs.mkdirSync(bin);
    const requestLog = path.join(directory, "requests.jsonl");
    fs.writeFileSync(
      path.join(bin, "gh"),
      `#!${process.execPath}\nconst fs=require('node:fs');fs.appendFileSync(process.env.REQUEST_LOG,JSON.stringify(process.argv.slice(2))+'\\n');if(process.argv[2]==='run')console.log('[]');\n`,
      { mode: 0o755 },
    );
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, REQUEST_LOG: requestLog };
    const gitAt = (cwd, ...args) => execFileSync("git", args, { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    gitAt(directory, "init", "--bare", remote);
    gitAt(directory, "clone", remote, checkout);
    const git = (...args) => gitAt(checkout, ...args);
    git("switch", "-c", "main");
    git("config", "user.name", "test");
    git("config", "user.email", "test@example.com");
    fs.writeFileSync(path.join(checkout, "package.json"), `${JSON.stringify(manifest("^0.6.0", "0.6.3"), null, 2)}\n`);
    fs.writeFileSync(path.join(checkout, "bun.lock"), "initial\n");
    fs.writeFileSync(path.join(checkout, "CHANGELOG.md"), changelog);
    git("add", ".");
    git("commit", "-m", "Initial");
    git("push", "origin", "main");
    git("push", "origin", "HEAD:refs/heads/dev");
    const initial = git("rev-parse", "HEAD");

    const script = fileURLToPath(new URL("./promote.mjs", import.meta.url));
    const promote = changed => spawnSync(process.execPath, [script], {
      cwd: checkout,
      env: { ...env, DEPENDENCY_UPDATE_CHANGED: String(changed) },
      encoding: "utf8",
    });

    // Rejects unexpected modified source file.
    fs.writeFileSync(path.join(checkout, "unexpected.txt"), "bad\n");
    const unexpected = promote(true);
    assert.notEqual(unexpected.status, 0);
    assert.match(unexpected.stderr, /unexpected files/);
    fs.unlinkSync(path.join(checkout, "unexpected.txt"));

    // Fast-forwards main and dev and dispatches release-npm.yml.
    fs.writeFileSync(path.join(checkout, "package.json"), `${JSON.stringify(manifest("^0.6.1", "0.6.4"), null, 2)}\n`);
    fs.appendFileSync(path.join(checkout, "bun.lock"), "updated\n");
    const ok = promote(true);
    assert.equal(ok.status, 0, ok.stderr);
    assert.equal(git("status", "--porcelain"), "");
    assert.equal(git("log", "-1", "--format=%s"), "chore(release): inline-truncate 0.6.4");
    const promoted = git("rev-parse", "HEAD");
    assert.notEqual(promoted, initial);
    assert.equal(gitAt(remote, "rev-parse", "main"), promoted);
    assert.equal(gitAt(remote, "rev-parse", "dev"), promoted);
    assert.match(fs.readFileSync(requestLog, "utf8"), /"workflow","run","release-npm\.yml"/);

    // Retry when already pushed recovers missing dispatch without making a new commit.
    assert.equal(promote(false).status, 0);
    assert.equal(git("rev-parse", "HEAD"), promoted);

    // Concurrent push to main aborts promotion cleanly without force-pushing.
    const tree = git("rev-parse", "HEAD^{tree}");
    const concurrent = git("commit-tree", tree, "-p", promoted, "-m", "Concurrent change");
    git("push", "origin", `${concurrent}:refs/heads/main`);
    git("push", "origin", `${concurrent}:refs/heads/dev`);
    fs.writeFileSync(path.join(checkout, "package.json"), `${JSON.stringify(manifest("^0.6.2", "0.6.5"), null, 2)}\n`);
    fs.appendFileSync(path.join(checkout, "bun.lock"), "next\n");
    const rejected = promote(true);
    assert.notEqual(rejected.status, 0);
    assert.equal(gitAt(remote, "rev-parse", "main"), concurrent);
    assert.equal(gitAt(remote, "rev-parse", "dev"), concurrent);
    assert.match(rejected.stderr, /rejected/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
