// Commits checked dependency updates, fast-forwards main and dev atomically
// without force-pushing, and requests trusted npm publication.
// Uses only Node built-ins so the privileged promote job needs no bun install.
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const commitMarker = "Dependency-Update: true";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const allowed = ["package.json", "bun.lock", "CHANGELOG.md", "size-baseline.json"];

export function devAheadOfMain() {
  git("fetch", "--no-tags", "origin", "refs/heads/main:refs/remotes/origin/main", "refs/heads/dev:refs/remotes/origin/dev");
  const mainSha = git("rev-parse", "origin/main");
  const devSha = git("rev-parse", "origin/dev");
  if (devSha === mainSha) return null;
  const ancestor = spawnSync("git", ["merge-base", "--is-ancestor", devSha, mainSha], { stdio: "ignore" });
  if (ancestor.status === 0) return null;
  return { mainSha, devSha };
}

function appendSummary(line) {
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${line}\n`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check-branches")) {
    const ahead = devAheadOfMain();
    const blocked = Boolean(ahead);
    if (ahead) {
      const message = `Skipping dependency update: origin/dev (${ahead.devSha}) is ahead of origin/main (${ahead.mainSha}). Ship dev to main first.`;
      console.log(message);
      appendSummary(message);
    }
    if (process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `dev_ahead=${blocked}\n`);
    }
    process.exit(0);
  }

  if (process.env.DEPENDENCY_UPDATE_CHANGED === "true") {
    const ahead = devAheadOfMain();
    if (ahead) {
      const message = `Skipping promotion: origin/dev (${ahead.devSha}) is ahead of origin/main (${ahead.mainSha}). Ship dev to main first.`;
      console.log(message);
      appendSummary(message);
      process.exit(0);
    }
    const files = git("diff", "--name-only").split("\n").filter(Boolean);
    if (!files.length || files.some(file => !allowed.includes(file)) || git("ls-files", "--others", "--exclude-standard")) {
      throw new Error("Dependency update changed unexpected files");
    }
    const { version } = JSON.parse(fs.readFileSync("package.json", "utf8"));
    git("config", "user.name", "github-actions[bot]");
    git("config", "user.email", "41898282+github-actions[bot]@users.noreply.github.com");
    git("add", "--", ...allowed);
    git("commit", "-m", `chore(release): inline-truncate ${version}`, "-m", commitMarker);
    // A concurrent main or dev push rejects this atomic fast-forward. The next
    // scheduled run retries from the newer main and reruns all checks; never force-push.
    git("push", "--atomic", "origin", "HEAD:refs/heads/main", "HEAD:refs/heads/dev");
  }

  if (git("log", "-1", "--format=%B").split("\n").includes(commitMarker)) {
    const sha = git("rev-parse", "HEAD");
    const runs = JSON.parse(
      execFileSync(
        "gh",
        ["run", "list", "--repo", "maxvyshniakov/inline-truncate", "--workflow", "release-npm.yml", "--commit", sha, "--json", "status,conclusion"],
        { encoding: "utf8" },
      ),
    );
    // Active or completed publication runs need no duplicate dispatch; failed runs stay visible.
    if (!runs.length) {
      execFileSync(
        "gh",
        ["workflow", "run", "release-npm.yml", "--repo", "maxvyshniakov/inline-truncate", "--ref", "main"],
        { stdio: "inherit" },
      );
      appendSummary(`Requested Release to npm for main after ${sha}.`);
    }
  }
}
