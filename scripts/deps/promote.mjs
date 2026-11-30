// Commits checked dependency updates, fast-forwards main and dev atomically
// without force-pushing, and requests trusted npm publication.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { commitMarker } from "./update.mjs";

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
const allowed = ["package.json", "bun.lock", "CHANGELOG.md"];

if (process.env.DEPENDENCY_UPDATE_CHANGED === "true") {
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
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Requested Release to npm for main after ${sha}.\n`);
    }
  }
}
