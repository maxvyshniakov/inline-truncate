# Publishing

## Branches
- Everyday destination: `dev`. Release destination: `main`.
- `main` only receives a SHA that `dev` receives in the same push, so `origin/main` stays an ancestor of `origin/dev`.
- Base branch for cleanup: `dev`.

## Gate
- The pre-push hook (`.githooks/pre-push`, written by `lanefather hooks sync`) runs `lanefather verify` on each pushed
  commit in a clean temporary worktree (using `.lanefather.toml` `[[checks.steps]]`). Release mode (`bun run verify -- --release`,
  enforcing no unreleased changelog entries) is checked by `package-kit release-gate`, `.github/workflows/check.yml` on `main`,
  and `.github/workflows/release-npm.yml`. Do not run verify by hand immediately before pushing.
- Every dependency comes from npmjs.org, so the hook's installs need no token.
- The hook holds a slotfather lease for the installs and every verification.

## Push
- `dev`: `lanefather promote <sha>`, with `<sha>` from `git rev-parse HEAD`. Push a SHA, never `HEAD` or a branch by name.
- `dev` and `main`: `lanefather promote <sha> --ship`.
- promote takes the landing lock that `.githooks/reference-transaction` requires of agent sessions, pushes the SHA and
  fast-forwards the local branches. Never use a bare `git push` to `dev` or `main` from local or agent sessions, and
  never force-push (the GitHub Actions dependency-update workflow's `promote` job fast-forwards both branches atomically
  in CI; see Automated dependency updates below).
- Landing a task branch: rebase onto `origin/dev`, push the tip.
- Standing permission (owner, 2026-11-24): an orchestrator pushes a green batch with every review resolved to `dev`
  without asking, and reports it in one line. `main`, a release and a publication to npmjs.org
  follow the standing permission under Release.

## CI
- `.github/workflows/check.yml` ("Library checks") runs on `main` pushes, pull requests and `workflow_dispatch`, on a
  GitHub-hosted `ubuntu-latest` runner. Nothing runs for `dev`. Never name a self-hosted runner in a workflow: the
  repository is meant to be public, where a pull request from a fork chooses the code a runner executes.
- It calls package-kit's reusable `verify.yml`: job `check / verify`, `bun run verify`, with `--release` for `main` and
  pull requests into `main`. A manual run on `dev` or a branch runs without it, so Unreleased entries pass.
- Find the run: `gh run list --workflow check.yml --commit <sha>`.
- A push to `dev` is finished when the hook passed and `git ls-remote origin dev` shows the SHA. A push to `main` is
  finished when Library checks has a final result on it (for the dependency-update workflow, whose `GITHUB_TOKEN` push
  does not start `check.yml`, checks already ran before promotion and `release-npm.yml`'s `check` job runs
  `verify --release` before publishing).

## Automated dependency updates
- `.github/workflows/update-dependencies.yml` ("Update dependencies") runs on `workflow_dispatch` (triggered by
  `inline-measure`'s `package-kit notify` on release), `repository_dispatch` (`types: [dependency-published]`), and a
  daily schedule on `main`.
- `bun run deps:update` (`scripts/deps/update.mjs`) reads `inline-measure` `latest` from npmjs.org, updates
  `package.json`, `bun.lock` and `CHANGELOG.md`, and cuts the release as `bun run release` does, size gate included: `patch` for in-range updates, or pre-1.0
  `minor` (`### Breaking`) for out-of-range `0.x` updates. Post-1.0 incompatible (`major`) updates are refused so major
  releases remain owner-driven. `bun run deps:update -- --dry-run` prints the planned update without writing files, even
  when `## Unreleased` has entries.
- Before installing or running checks, the workflow checks whether `origin/dev` is ahead of `origin/main`
  (`node scripts/deps/promote.mjs --check-branches`). When `dev` is ahead, the run stops cleanly without mutating
  branches so `origin/main` always stays an ancestor of `origin/dev`.
- Job separation: the `update` job runs `bun install`, `deps:update`, `verify --release` and the Playwright browser
  checks with `contents: read` and `persist-credentials: false`, then uploads only `package.json`, `bun.lock`,
  `CHANGELOG.md` and `size-baseline.json`. Only the separate `promote` job (no `bun install`, no package code execution) holds `contents: write`
  and `actions: write`, runs `node scripts/deps/promote.mjs` to re-check `dev` vs `main`, commits with the
  `Dependency-Update: true` trailer, fast-forwards `main` and `dev` atomically without force-pushing, and dispatches
  `release-npm.yml` for `main`.

## Release
- Standing permission (owner, 2026-11-24): agents release and publish a patch or minor of the package in `docs/agents/hooks.json` `release_standing` without asking, once the release gate passed on the commit and every review is resolved, with the plain commands below, each alone, from the repository root. A major or breaking change (except automated pre-1.0 `inline-measure` dependency updates via `update-dependencies.yml`), a first publication, and visibility, access or Pages changes stay the owner's command each time. The guard reads the opt-in from `main`, so it applies from the first release after this file lands there.
- Rules: [docs/VERSIONING.md](../VERSIONING.md). Cut right before pushing to `main`: `bun run release -- <patch|minor|major>`.
- The cut builds the package, writes its bundle sizes to the changelog and `size-baseline.json`, and is refused when a
  bundle holds a package outside its list (`size` in `package-kit.config.mjs`). There is no byte limit.
- Publish from GitHub Actions, after the release commit is on `origin/main`:
  `gh workflow run release-npm.yml --ref main`. Its `check` job runs `verify --release`; its `publish` job (the only
  one with `id-token: write`) publishes to npmjs.org with trusted publishing and provenance, tags `v<version>`, then
  requests Data Grid's catalog dependency workflow.
- `bun run release:publish` outside Actions refuses and names that command.
- npmjs.org trusts `release-npm.yml` once, the owner's step:
  `npm trust github inline-truncate --file release-npm.yml --repo maxvyshniakov/inline-truncate --allow-publish`.
- First publication, as it happened for 0.5.0: the owner published from their machine
  (`npm publish --access public`, no provenance) and pushed the tag by hand. A version `0.0.0-stage` is not a
  placeholder to publish (the registry refuses it); npmjs.org creates it when a trusted publisher is set up for a
  new name on the website. That publisher stays "Pending validation" until one publication from `release-npm.yml`;
  for inline-truncate that must happen before 2026-11-26 05:41 UTC.
- Data Grid adopts the release through its catalog dependency workflow, under the standing approval to release Data Grid
  when every check passes (maxvyshniakov/data-grid docs/CATALOG-DEPENDENCIES.md).

## After publish
- `npm view inline-truncate version` names the new version; `git ls-remote --tags origin v<version>` shows
  the tag.
- The old name, `@maxvyshniakov/text-truncate` (up to 0.4.1), lives only in the private GitHub Packages registry; it
  never existed on npmjs.org, so there is nothing to `npm deprecate`, and GitHub Packages has no deprecation.
- The Data Grid request only warns on failure (the workflow token cannot dispatch another repository's workflow); retry
  it locally with `bunx package-kit notify`.

## Report
- The pushed SHA per branch; for `main`, the Library checks run link and result; for a release, the published version,
  the tag and the release-npm run link.
