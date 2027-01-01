# Text Truncate

React text truncation and search highlighting. It depends on Inline Measure and
must not require Sid-Kit or Data Grid CSS. Application labels, routes and
fetching stay outside the package.

The repository is `maxvyshniakov/inline-truncate`, renamed from `text-truncate` on 2026-11-24; a local checkout
may keep the old folder name. Old changelog entries and `docs/performance/` records keep the old names.

The package is published to npmjs.org as `inline-truncate` (public access, trusted
publishing from `.github/workflows/release-npm.yml`) as part of a release (docs/VERSIONING.md).
Every dependency comes from npmjs.org, so installing needs no token. Changing the repository's
visibility, a first publication to npmjs.org or enabling Pages needs explicit authorization.

Behavior changes need focused tests. Public contracts need matching README and
changelog entries under `## Unreleased`; cut them into a version with
`bun run release -- <patch|minor|major>` right before pushing to main.
All default examples and documentation use English.

- Supported browsers: Chrome/Edge 143+, Firefox 146+, Safari 18+ on 28 December 2026; the rule, and when a
  fallback may go, is `packages/sid-kit/docs/supported-browsers.md` in `maxvyshniakov/sid-kit`.
- Pushing, CI, releases and publishing: [docs/agents/publishing.md](docs/agents/publishing.md).
- Checks, the `bun run verify` gate and pins: [docs/agents/checks.md](docs/agents/checks.md).
- Issue tracker and reconciliation: [docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).
- Release, publish, changelog checks and packed-consumer checks come from `@maxvyshniakov/package-kit`
  (`package-kit.config.mjs`); declarative verification steps and the `pre-push` / `reference-transaction` hooks
  come from Lanefather (`.lanefather.toml`), with `scripts/verify.mjs` for CI and `release-gate`.
