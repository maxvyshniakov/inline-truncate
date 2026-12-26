import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { BROWSER_SCRIPT_TIMEOUT, ENGINES } from "../../package-kit.config.mjs";
import { BROWSER_SCRIPTS, buildSteps } from "../verify.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));

function stripQuotes(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'")) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"'))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function parseWorkflowJobs(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const jobs = {};
  let inJobs = false;
  let currentJob = null;
  let inSteps = false;
  let currentStep = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;
    const indent = line.match(/^ */)[0].length;
    const trimmed = line.trim();

    if (indent === 0) {
      inJobs = trimmed === "jobs:";
      currentJob = null;
      inSteps = false;
      currentStep = null;
      continue;
    }
    if (!inJobs) continue;

    if (indent === 2 && trimmed.endsWith(":")) {
      const jobId = trimmed.slice(0, -1);
      currentJob = { id: jobId, runsOn: null, uses: null, with: {}, steps: [] };
      jobs[jobId] = currentJob;
      inSteps = false;
      currentStep = null;
      continue;
    }
    if (!currentJob) continue;

    if (indent === 4) {
      currentStep = null;
      if (trimmed === "steps:") {
        inSteps = true;
        continue;
      }
      inSteps = false;
      if (trimmed.startsWith("runs-on:")) {
        const rest = trimmed.slice("runs-on:".length).trim();
        if (rest) {
          currentJob.runsOn = stripQuotes(rest);
        } else {
          const runners = [];
          while (i + 1 < lines.length) {
            const next = lines[i + 1];
            if (/^\s*(?:#.*)?$/.test(next)) {
              i++;
              continue;
            }
            if (next.match(/^ */)[0].length <= 4) break;
            i++;
            const item = next.trim();
            if (item.startsWith("- ")) runners.push(stripQuotes(item.slice(2)));
          }
          currentJob.runsOn = runners;
        }
      } else if (trimmed.startsWith("uses:")) {
        currentJob.uses = stripQuotes(trimmed.slice("uses:".length));
      } else if (trimmed === "with:") {
        while (i + 1 < lines.length) {
          const next = lines[i + 1];
          if (/^\s*(?:#.*)?$/.test(next)) {
            i++;
            continue;
          }
          if (next.match(/^ */)[0].length <= 4) break;
          i++;
          const [key, ...rest] = next.trim().split(":");
          currentJob.with[key.trim()] = stripQuotes(rest.join(":"));
        }
      }
      continue;
    }

    if (inSteps && indent === 6 && trimmed.startsWith("- ")) {
      currentStep = {};
      currentJob.steps.push(currentStep);
      const entry = trimmed.slice(2);
      i = applyStepProperty(lines, i, 8, currentStep, entry);
      continue;
    }

    if (inSteps && currentStep && indent === 8) {
      i = applyStepProperty(lines, i, 8, currentStep, trimmed);
    }
  }

  return jobs;
}

function applyStepProperty(lines, index, propIndent, step, entry) {
  const colon = entry.indexOf(":");
  if (colon < 0) return index;
  const key = entry.slice(0, colon).trim();
  const rest = entry.slice(colon + 1).trim();

  if (key === "run" && /^[|>][-+]?$/.test(rest)) {
    const blockLines = [];
    let i = index;
    while (i + 1 < lines.length) {
      const next = lines[i + 1];
      if (next.trim() === "") {
        blockLines.push("");
        i++;
        continue;
      }
      const nextIndent = next.match(/^ */)[0].length;
      if (nextIndent <= propIndent) break;
      blockLines.push(next);
      i++;
    }
    const nonEmpty = blockLines.filter((line) => line.trim() !== "");
    const minIndent = nonEmpty.reduce(
      (min, line) => Math.min(min, line.match(/^ */)[0].length),
      Infinity,
    );
    step.run = blockLines
      .map((line) => (line.length >= minIndent ? line.slice(minIndent) : ""))
      .join("\n")
      .trimEnd();
    return i;
  }

  if (rest) {
    step[key] = stripQuotes(rest);
  }
  return index;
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
    const jobs = parseWorkflowJobs(fs.readFileSync(path.join(workflowsDir, file), "utf8"));
    for (const [jobId, job] of Object.entries(jobs)) {
      if (job.uses) {
        assert.equal(job.runsOn, null, `${file}#${jobId}: reusable workflow call must not set runs-on`);
        assert.equal(job.with["runs-on"], undefined, `${file}#${jobId}: must not override reusable workflow runner`);
        assert.equal(job.with.runner, undefined, `${file}#${jobId}: must not override reusable workflow runner`);
      } else {
        assert.equal(job.runsOn, "ubuntu-latest", `${file}#${jobId}: expected ubuntu-latest, got ${JSON.stringify(job.runsOn)}`);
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

  const checkJobs = parseWorkflowJobs(
    fs.readFileSync(path.join(root, ".github/workflows/check.yml"), "utf8"),
  );
  const browserJob = checkJobs.browser;
  assert.ok(browserJob, "check.yml must define jobs.browser");
  assert.equal(browserJob.runsOn, "ubuntu-latest");
  assert.ok(
    browserJob.steps.some((step) => step.run === expectedInstall),
    `check.yml jobs.browser must run "${expectedInstall}"`,
  );
  const checkBrowserStep = browserJob.steps.find(
    (step) => typeof step.run === "string" && step.run.includes("check:browser:engine"),
  );
  assert.ok(checkBrowserStep, "check.yml jobs.browser must have a browser check run step");

  const checkExecution = executeBrowserRunScript(checkBrowserStep.run);
  assert.equal(checkExecution.status, 0, checkExecution.stderr);
  assert.deepEqual(checkExecution.recorded, expectedCommands);

  const checkFailure = executeBrowserRunScript(checkBrowserStep.run, {
    failTarget: "check:highlight:engine -- --browser=webkit",
  });
  assert.notEqual(checkFailure.status, 0, "check.yml browser step must fail when check:highlight:engine fails");

  const updateJobs = parseWorkflowJobs(
    fs.readFileSync(path.join(root, ".github/workflows/update-dependencies.yml"), "utf8"),
  );
  const updateJob = updateJobs.update;
  assert.ok(updateJob, "update-dependencies.yml must define jobs.update");
  assert.equal(updateJob.runsOn, "ubuntu-latest");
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
  assert.equal(
    updateJob.steps[updateBrowserIndex].if,
    "steps.branches.outputs.dev_ahead != 'true' && steps.update.outputs.changed == 'true'",
  );

  const updateExecution = executeBrowserRunScript(updateJob.steps[updateBrowserIndex].run);
  assert.equal(updateExecution.status, 0, updateExecution.stderr);
  assert.deepEqual(updateExecution.recorded, expectedCommands);

  const updateFailure = executeBrowserRunScript(updateJob.steps[updateBrowserIndex].run, {
    failTarget: "check:highlight:engine -- --browser=firefox",
  });
  assert.notEqual(
    updateFailure.status,
    0,
    "update-dependencies.yml browser step must fail when check:highlight:engine fails",
  );
});
