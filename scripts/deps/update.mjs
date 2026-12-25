// Automated upstream dependency updater for inline-measure.
// Reads npmjs.org `latest`, writes the new range with its changelog entry, and cuts
// the release with package-kit like any other. --dry-run prints the plan and writes nothing.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  compareVersions,
  nextVersion,
  parseChangelog,
  parseVersion,
  satisfiesCaret,
} from "@maxvyshniakov/package-kit/changelog";
import { today } from "@maxvyshniakov/package-kit/release";
export { commitMarker } from "./promote.mjs";

export const dependency = "inline-measure";

const defaultRoot = fileURLToPath(new URL("../..", import.meta.url));
const paths = {
  manifest: "package.json",
  changelog: "CHANGELOG.md",
};

function stableLatest(name, data) {
  if (data?.name !== name) throw new Error(`Registry name mismatch for ${name}`);
  const latest = data["dist-tags"]?.latest;
  // Prereleases are never adopted implicitly, including a prerelease tagged latest.
  parseVersion(latest);
  if (data.versions?.[latest]?.version !== latest || data.versions[latest].name !== name) {
    throw new Error(`Registry does not serve ${name}@${latest}`);
  }
  return latest;
}

export function planUpdate(manifest, metadata) {
  const range = manifest.dependencies?.[dependency];
  if (typeof range !== "string" || !range.startsWith("^")) {
    throw new Error(`Expected caret range for ${dependency}, got ${range}`);
  }
  const current = range.slice(1);
  parseVersion(current);
  const latest = stableLatest(dependency, metadata);
  if (compareVersions(latest, current) < 0) {
    throw new Error(`Refusing to downgrade ${dependency} from ${current} to ${latest}`);
  }
  if (latest === current) return null;
  const compatible = satisfiesCaret(range, latest);
  return {
    name: dependency,
    from: current,
    range,
    newRange: `^${latest}`,
    version: latest,
    compatible,
  };
}

function changelogEntry(update) {
  return update.compatible
    ? `- Update ${update.name} from ${update.range} to ${update.newRange}.`
    : `- Breaking: update ${update.name} from ${update.range} to ${update.newRange}.\n`
      + `  No transition period: inline-truncate builds against one ${update.name} range at a time, and the release outside the old range is the one it now uses.`;
}

export function releaseUpdate(manifest, changelog, update, { allowUnreleased = false } = {}) {
  const parsed = parseChangelog(changelog);
  if (parsed.errors.length) {
    throw new Error("Expected a released, valid inline-truncate changelog");
  }
  const hasUnreleased = Boolean(parsed.unreleased.trim());
  if (hasUnreleased && !allowUnreleased) {
    throw new Error("Expected a released, valid inline-truncate changelog");
  }
  if (!update.compatible && parseVersion(manifest.version)[0] >= 1) {
    throw new Error(
      `Refusing unattended major release for incompatible ${update.name} update (${update.range} → ${update.newRange}) after 1.0.0`,
    );
  }
  const level = update.compatible ? "patch" : "minor";
  const version = nextVersion(manifest.version, level);
  if (hasUnreleased) {
    return {
      level,
      version,
      changelog: null,
      blocked: "CHANGELOG.md has unreleased entries; a non-dry-run update will refuse until they are released.",
    };
  }
  const heading = update.compatible ? "Changed" : "Breaking";
  const section = `### ${heading}\n\n${changelogEntry(update)}`;
  return { level, version, changelog: changelog.replace("## Unreleased", `## Unreleased\n\n${section}`), blocked: null };
}

// Computes the files that adopt the update, unreleased, without writing anything;
// `bun install` then moves bun.lock, and the release cuts the version.
export function planDependencyUpdate(read, metadata, { allowUnreleased = false } = {}) {
  const manifest = JSON.parse(read(paths.manifest));
  const from = manifest.version;
  const update = planUpdate(manifest, metadata);
  if (!update) return { update: null, from, files: {} };
  const release = releaseUpdate(manifest, read(paths.changelog), update, { allowUnreleased });
  const nextManifest = {
    ...manifest,
    dependencies: {
      ...manifest.dependencies,
      [update.name]: update.newRange,
    },
  };
  return {
    update,
    from,
    level: release.level,
    version: release.version,
    blocked: release.blocked,
    files: release.blocked
      ? {}
      : {
          [paths.manifest]: `${JSON.stringify(nextManifest, null, 2)}\n`,
          [paths.changelog]: release.changelog,
        },
  };
}

export function describePlan(plan) {
  if (!plan.update) return `${dependency} is already current.`;
  const { update } = plan;
  const lines = [
    `${update.name}: ${update.from} → ${update.version}, range ${update.range} → ${update.newRange}${update.compatible ? "" : " (incompatible)"}`,
    `inline-truncate ${plan.from} → ${plan.version} (${plan.level})`,
  ];
  if (plan.blocked) lines.push(`Note: ${plan.blocked}`);
  return lines.join("\n");
}

export async function readRegistry(name, fetcher = fetch) {
  const response = await fetcher(`https://registry.npmjs.org/${name}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`Registry request for ${name} failed (${response.status})`);
  return response.json();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dryRun = process.argv.includes("--dry-run");
  const root = process.env.DEPS_UPDATE_ROOT ? path.resolve(process.env.DEPS_UPDATE_ROOT) : defaultRoot;
  const date = process.env.DEPS_UPDATE_DATE || today();
  const read = file => fs.readFileSync(path.join(root, file), "utf8");
  const write = (file, value) => fs.writeFileSync(path.join(root, file), value);
  const metadata = process.env.DEPS_UPDATE_METADATA_JSON
    ? JSON.parse(process.env.DEPS_UPDATE_METADATA_JSON)
    : await readRegistry(dependency);
  const plan = planDependencyUpdate(read, metadata, { allowUnreleased: dryRun });
  const summary = describePlan(plan);
  if (dryRun) {
    console.log(`Dry run, nothing written:\n${summary}`);
  } else {
    if (plan.update) {
      for (const [file, text] of Object.entries(plan.files)) write(file, text);
      execFileSync("bun", ["install", "--no-cache"], { cwd: root, stdio: "inherit" });
      // The same cut as by hand: it builds, checks the bundle sizes and moves their baseline. A refusal fails here.
      execFileSync("bun", ["run", "release", "--", plan.level, `--date=${date}`], { cwd: root, stdio: "inherit" });
    }
    console.log(summary);
    if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${Boolean(plan.update)}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n`);
  }
}
