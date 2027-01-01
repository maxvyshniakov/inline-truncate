import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BROWSER_SCRIPT_TIMEOUT, ENGINES } from "../../package-kit.config.mjs";
import { BROWSER_SCRIPTS, buildSteps } from "../verify.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

function parseWorkflow(filePath) {
  const stdout = execFileSync(
    "bun",
    [
      "-e",
      'const fs=require("node:fs"); console.log(JSON.stringify(Bun.YAML.parse(fs.readFileSync(process.argv[1], "utf8"))))',
      filePath,
    ],
    { cwd: root, encoding: "utf8" },
  );
  return JSON.parse(stdout);
}

function assertCompatibleShell(workflow, job, step, label) {
  for (const [scope, shell] of [
    ["workflow defaults.run.shell", workflow.defaults?.run?.shell],
    ["job defaults.run.shell", job.defaults?.run?.shell],
    ["step shell", step.shell],
  ]) {
    assert.ok(
      shell === undefined || shell === "bash",
      `${label}: unexpected ${scope} override (${JSON.stringify(shell)})`,
    );
  }
}

function executeBrowserRunScript(runScript, { failTarget = "" } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "workflow-browser-parity-"));
  try {
    const bin = path.join(directory, "bin");
    const logFile = path.join(directory, "commands.jsonl");
    fs.mkdirSync(bin);
    fs.writeFileSync(logFile, "");

    // Stand-in for GNU coreutils `timeout [--kill-after=N] DURATION CMD [ARGS...]`.
    fs.writeFileSync(
      path.join(bin, "timeout"),
      `#!/bin/sh
while [ "$#" -gt 0 ]; do
  case "$1" in
    -k|--kill-after|-s|--signal) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
export RECORDED_TIMEOUT_SECONDS="$1"
shift
exec "$@"
`,
      { mode: 0o755 },
    );

    // Stand-in for `bun`: records timeout + exact argv boundaries and fails on request.
    fs.writeFileSync(
      path.join(bin, "bun"),
      `#!/bin/sh
printf '%s' "\${RECORDED_TIMEOUT_SECONDS:-}" >> "$WORKFLOW_COMMAND_LOG"
for arg in "$@"; do
  printf '\\t%s' "$arg" >> "$WORKFLOW_COMMAND_LOG"
done
printf '\\n' >> "$WORKFLOW_COMMAND_LOG"
if [ -n "\${FAIL_TARGET:-}" ]; then
  case "$*" in
    *"$FAIL_TARGET"*) exit 1 ;;
  esac
fi
`,
      { mode: 0o755 },
    );

    // GitHub Actions runs Linux `run:` blocks under `bash --noprofile --norc -eo pipefail`.
    const run = spawnSync("bash", ["--noprofile", "--norc", "-eo", "pipefail", "-c", runScript], {
      cwd: directory,
      env: {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env.PATH}`,
        TMPDIR: "/tmp",
        WORKFLOW_COMMAND_LOG: logFile,
        FAIL_TARGET: failTarget,
      },
      encoding: "utf8",
    });

    const recorded = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [rawTimeout, ...bunArgs] = line.split("\t");
        return {
          timeoutSeconds: rawTimeout ? Number(rawTimeout) : null,
          bunArgs,
        };
      });

    return { status: run.status, stderr: run.stderr, recorded };
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}

test("every BROWSER_SCRIPTS entry in scripts/verify.mjs is defined in package.json and includes check:highlight:engine", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const scripts = Object.values(BROWSER_SCRIPTS);
  assert.ok(scripts.includes("check:highlight:engine"));
  for (const script of scripts) {
    assert.equal(typeof manifest.scripts[script], "string", `missing package.json script: ${script}`);
  }

  const browserSteps = buildSteps({ browser: true });
  assert.deepEqual(
    browserSteps.map((step) => step.command),
    ENGINES.flatMap((engine) =>
      scripts.map((script) => ["bun", ["run", script, "--", `--browser=${engine}`]]),
    ),
  );
  assert.deepEqual(
    buildSteps({ release: false })[0].command,
    ["bun", ["run", "check:changelogs"]],
  );
  assert.deepEqual(
    buildSteps({ release: true })[0].command,
    ["bun", ["run", "check:changelogs", "--", "--release"]],
  );
  // A lowered count only warns while a release is checked; any other run fails on it.
  const hygieneCommand = (release) => buildSteps({ release }).find((step) => step.name === "test-hygiene").command;
  assert.deepEqual(hygieneCommand(false), ["bun", ["run", "check:hygiene"]]);
  assert.deepEqual(hygieneCommand(true), ["bun", ["run", "check:hygiene", "--", "--warn-lowered"]]);

  const cliReject = spawnSync(process.execPath, [path.join(root, "scripts/verify.mjs"), "--unknown-flag"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(cliReject.status, 2);
  assert.match(cliReject.stderr, /unknown flag\(s\): --unknown-flag/);
});

test("all GitHub workflows stay on GitHub-hosted ubuntu-latest runners", () => {
  const workflowsDir = path.join(root, ".github/workflows");
  const files = fs.readdirSync(workflowsDir).filter((file) => /\.ya?ml$/.test(file));
  assert.ok(files.includes("check.yml"));
  assert.ok(files.includes("update-dependencies.yml"));

  for (const file of files) {
    const workflow = parseWorkflow(path.join(workflowsDir, file));
    const jobs = workflow.jobs ?? {};
    assert.ok(Object.keys(jobs).length > 0, `${file}: expected at least one job`);
    for (const [jobId, job] of Object.entries(jobs)) {
      if (job.uses) {
        assert.equal(job["runs-on"], undefined, `${file}#${jobId}: reusable workflow call must not set runs-on`);
        assert.equal(job.with?.["runs-on"], undefined, `${file}#${jobId}: must not override reusable workflow runner`);
        assert.equal(job.with?.runner, undefined, `${file}#${jobId}: must not override reusable workflow runner`);
      } else {
        assert.equal(
          job["runs-on"],
          "ubuntu-latest",
          `${file}#${jobId}: expected ubuntu-latest, got ${JSON.stringify(job["runs-on"])}`,
        );
      }
    }
  }
});

test("check.yml and update-dependencies.yml both execute every script in scripts/verify.mjs BROWSER_SCRIPTS across all engines", () => {
  const expectedCommands = ENGINES.flatMap((engine) =>
    Object.values(BROWSER_SCRIPTS).map((script) => ({
      timeoutSeconds: BROWSER_SCRIPT_TIMEOUT * 60,
      bunArgs: ["run", script, "--", `--browser=${engine}`],
    })),
  );
  const expectedInstall = `bunx playwright install --with-deps ${ENGINES.join(" ")}`;

  const checkWorkflow = parseWorkflow(path.join(root, ".github/workflows/check.yml"));
  const browserJob = checkWorkflow.jobs?.browser;
  assert.ok(browserJob, "check.yml must define jobs.browser");
  assert.equal(browserJob["runs-on"], "ubuntu-latest");
  assert.ok(!browserJob["continue-on-error"], "check.yml jobs.browser must not set continue-on-error");
  assert.equal(browserJob.if, undefined, "check.yml jobs.browser must not set a disabling if:");
  assert.ok(
    browserJob.steps.some((step) => step.run === expectedInstall),
    `check.yml jobs.browser must run "${expectedInstall}"`,
  );
  const checkBrowserStep = browserJob.steps.find(
    (step) => typeof step.run === "string" && step.run.includes("check:browser:engine"),
  );
  assert.ok(checkBrowserStep, "check.yml jobs.browser must have a browser check run step");
  assert.ok(!checkBrowserStep["continue-on-error"], "check.yml browser step must not set continue-on-error");
  assert.equal(checkBrowserStep.if, undefined, "check.yml browser step must not set a disabling if:");
  assertCompatibleShell(checkWorkflow, browserJob, checkBrowserStep, "check.yml#browser");

  const checkExecution = executeBrowserRunScript(checkBrowserStep.run);
  assert.equal(checkExecution.status, 0, checkExecution.stderr);
  assert.deepEqual(checkExecution.recorded, expectedCommands);

  const checkFailure = executeBrowserRunScript(checkBrowserStep.run, {
    failTarget: "check:highlight:engine -- --browser=firefox",
  });
  assert.notEqual(checkFailure.status, 0, "check.yml browser step must fail when check:highlight:engine fails");
  assert.ok(
    checkFailure.recorded.length < expectedCommands.length,
    "check.yml browser step must stop early on failure instead of running remaining engines",
  );

  const updateWorkflow = parseWorkflow(path.join(root, ".github/workflows/update-dependencies.yml"));
  const updateJob = updateWorkflow.jobs?.update;
  assert.ok(updateJob, "update-dependencies.yml must define jobs.update");
  assert.equal(updateJob["runs-on"], "ubuntu-latest");
  assert.ok(!updateJob["continue-on-error"], "update-dependencies.yml jobs.update must not set continue-on-error");
  const installIndex = updateJob.steps.findIndex((step) => step.run === expectedInstall);
  const updateBrowserIndex = updateJob.steps.findIndex(
    (step) => typeof step.run === "string" && step.run.includes("check:browser:engine"),
  );
  const uploadIndex = updateJob.steps.findIndex(
    (step) => typeof step.uses === "string" && step.uses.startsWith("actions/upload-artifact@"),
  );
  assert.ok(installIndex >= 0, `update-dependencies.yml jobs.update must run "${expectedInstall}"`);
  assert.ok(updateBrowserIndex > installIndex, "update-dependencies.yml browser checks must run after Playwright install");
  assert.ok(uploadIndex > updateBrowserIndex, "update-dependencies.yml browser checks must gate artifact upload");
  const updateBrowserStep = updateJob.steps[updateBrowserIndex];
  assert.ok(
    !updateBrowserStep["continue-on-error"],
    "update-dependencies.yml browser step must not set continue-on-error",
  );
  assertCompatibleShell(updateWorkflow, updateJob, updateBrowserStep, "update-dependencies.yml#update");
  assert.equal(
    updateBrowserStep.if,
    "steps.branches.outputs.dev_ahead != 'true' && steps.update.outputs.changed == 'true'",
  );

  const updateExecution = executeBrowserRunScript(updateBrowserStep.run);
  assert.equal(updateExecution.status, 0, updateExecution.stderr);
  assert.deepEqual(updateExecution.recorded, expectedCommands);

  const updateFailure = executeBrowserRunScript(updateBrowserStep.run, {
    failTarget: "check:highlight:engine -- --browser=firefox",
  });
  assert.notEqual(
    updateFailure.status,
    0,
    "update-dependencies.yml browser step must fail when check:highlight:engine fails",
  );
  assert.ok(
    updateFailure.recorded.length < expectedCommands.length,
    "update-dependencies.yml browser step must stop early on failure instead of running remaining engines",
  );
});
