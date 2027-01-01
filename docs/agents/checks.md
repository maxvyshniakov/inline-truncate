# Checks

## Focused
- Unit tests: `bunx vitest --config vitest.config.ts run src/<file>.test.ts`.
  `bun run test` runs `scripts/**/*.test.mjs` in Node, and `*.test.{ts,tsx}` under `src/` (outside `src/oracles/`) and
  `*.test.{ts,tsx,mts,cts}` under `scripts/` in Vitest; `bun run test:oracles` runs `src/oracles/*.oracle.test.ts`.
  `scripts/verify.test.mjs` fails for a `*.test.*` or `*.spec.*` file under `src/` or `scripts/`, or a `test-*` file under
  `scripts/`, that neither runs: another name or extension, or an oracle file with no test that the `-t` of
  `test:oracles` selects. Vitest defaults to happy-dom: start a script test that needs plain Node with
  `// @vitest-environment node`.
- Types: `bun run typecheck:fast` (the build config only), `bun run typecheck` (build, tests and the
  TypeScript under `scripts/`; `scripts/verify.test.mjs` fails for a file it misses).
- Lint: `bun run lint`. It includes the `@interfere/landmines` rules for tests that lie or flake, as errors;
  `scripts/lint-config.test.mjs` plants a violation of each. Fix the finding, never suppress it. Off:
  - `no-test-doubles` outside `scripts/` and `src/oracles/`: happy-dom has no Canvas, layout or frames, so those tests
    replace them (74 findings).
  - `no-cold-start-in-test` in `scripts/`: the script tests exist to start processes.
  - `no-stale-render-assertion`, `no-styling-class-assertion`, `no-clipboard-read-text` and `strict-msw`: no
    `*.browser.test.*` files or MSW here.

  An `allow` entry in `.oxlintrc.json` is a file's exact count of findings: `scheduler.oracle.test.ts` (8, frames) and
  `scripts/a11y/pointer.mjs` (2 waits for the browser's own multi-click interval, which has no event). Lint fails above
  it and below it: lower the count after removing a finding, never raise it.
- Changelog: `bun run check:changelogs`.
- Test hygiene: `bun run check:hygiene` after changing a test or a browser check (`scripts/a11y/`, `scripts/highlight/`,
  `scripts/browser-harness.mjs`). The rules are `testHygiene` in `package-kit.config.mjs`. `test-hygiene-baseline.json`
  freezes, per rule and file, the `ui-assertion`, `css-file-read` and `inline-browser-mock` findings that predate the rules;
  every other rule has none. Counts only shrink: a new finding fails, in a listed file or a clean one. After removing one,
  run `bun run check:hygiene -- --update` and commit the lower baseline; until then the check fails (`verify --release`
  only warns). Never raise a count: fix the test, use the shared mocks in `src/__tests__/measured-layout.ts`, or give a
  wait that is meant to be fixed a `// sleep-ok: <reason>` comment.
- Oracles: `bun run test:oracles` after a change to `src/truncation.ts`, `src/graphemes.ts` or `src/scheduler.ts` (below).

## Full gate
- `bun run verify` (`scripts/verify.mjs`, leased via `scripts/run-leased.mjs 1`): changelog, `package-kit check`, build,
  bundle size, packed consumer, lint, test hygiene, tests, oracles and types. Declarative local/pre-push steps live in `.lanefather.toml` (`lanefather verify`).
- The two step lists must match: `scripts/verify.test.mjs` fails when a step or its command is in one only, or
  when verify lists a step before one it `needs`. What `verify --release` adds to a step is listed there as `RELEASE_ARGUMENTS`; the browser steps run only under `--browser`.
  When a step starts reading another file, add that file to its `inputs`.
- The pre-push hook runs `lanefather verify`; run it by hand only to reproduce a hook failure.
- Dependencies: the packed-consumer check lists every package an install may bring (`packedConsumer.allowedDependencies` in
  `package-kit.config.mjs`), transitive ones included. A new one is the owner's decision; never extend the list to clear a failure.
- Bundles: `bun run check:size` (after a build) fails when a bundle holds a package outside its own, shorter list (`size`
  there). Its bytes are a report.

## Oracles
- `src/oracles/*.oracle.test.ts` (`@tanstack/oracles`) check generated text, widths, modes and scripts against the
  brute-force references in `src/oracles/*-model.ts`, which import no production code. They run in Node through
  `vitest.oracles.config.ts`; `bun run test` skips them and `tsconfig.build.json` keeps them out of `dist`.
- `bun run test:oracles`, a verify step, runs only the fixed-seed, calibration and determinism tests. A calibration feeds
  the check a wrong answer that its law must reject: add one with each new law.
- `bun run test:oracles:deep` adds random seeds at 25 times the runs. Run it by hand after changing the search, never in
  the gate. On a failure, keep the `Replay:` line and add the shrunk history to the suite's `constructed` histories.
- Gaps: `slotfather run -n 1 -- bunx oracle-gaps --package . --config vitest.oracles.config.ts --source src/<file>.ts`
  (omit `--source` for a full sweep; `0.0.11+` shares `~/.cache/oracle-gaps/store` across worktrees, reports `uncovered`,
  and supports `oracle-gaps start` / `watch` / `stop`).
- `oracle-gaps` 0.0.11 reports a false kill when a surviving mutant's full run passes its work budget (TanStack/oracles#352).
  A kill of 0 seconds in `results.json` that names many histories proves nothing: apply that mutant by hand and run the suite.
- Mutants in `src/scheduler.ts` that change nothing, so no law can reject them:
  - `measureJobImmediate`, `width <= 0 || !computed || !style` (`<=` to `<`, either `||` to `&&`): `readJobLayout` returns
    width 0 exactly when it returns no computed style and no snapshot. The checks repeat each other for the type checker.
  - `measureJobImmediate`, the answer for an inactive job (`true` to `false`): a caller that hears `false` calls
    `scheduleJob`, which returns for an inactive job.
  - `cancelIdleFrame` and `scheduleJob`, `scheduledCancelFn?.call` to `.call`: it is null only while no frame is scheduled,
    and neither gets there then. Every supported browser has `cancelAnimationFrame`.

## Heavy checks
- `bun run verify`, `bun run verify:browser`, and the pre-push hook take one slotfather slot themselves (`scripts/run-leased.mjs`
  when `slotfather` is on `PATH`, or `lanefather hooks pre-push`). Wrap any new heavy script as
  `node scripts/run-leased.mjs <slots> <command>` (or `slotfather run -n <slots> -- <command>`).

## Browser and visual
- No Storybook. Unit tests run in happy-dom.
- `bun run verify:browser` (`scripts/verify.mjs --browser`): runs the correctness check (`scripts/perf/run.mjs --check`),
  `scripts/a11y/check.mjs`, `scripts/a11y/pointer.mjs` and `scripts/highlight/check.mjs` in Chromium, Firefox and WebKit,
  one script at a time under one slot. Each script has a
  hard timeout of 4 minutes, after which verify stops its whole process tree. package-kit's local release gate runs
  it after `verify --release`. Hosted CI (`.github/workflows/check.yml`, `browser` job on `ubuntu-latest`) and
  automated dependency updates (`.github/workflows/update-dependencies.yml`, `update` job on `ubuntu-latest`) install
  Playwright Chromium, Firefox and WebKit and run `check:browser:engine`, `check:a11y:engine`, `check:a11y:pointer`
  and `check:highlight:engine` across all three engines. Run `bun run verify:browser` locally before handing
  back any change under `src/` or `scripts/`: the plain `verify` gate does not run it.
- `bun run check:a11y`: accessible text, copy and find, then pointer, selection, overflow and focus on a table of
  truncated cells (`scripts/a11y/pointer.mjs`, which also fails when a measured root makes a flush scrolling box
  scroll), in Chromium, Firefox (the installed stable, over WebDriver BiDi)
  and WebKit, one engine at a time, behind one heavy slot, each script stopped with its process group after the same
  4 minutes (`scripts/a11y/all.mjs`). Run it for changes to the rendered DOM. Reports land in `artifacts/a11y/`.
- `scripts/highlight/check.mjs --browser=<engine>`: how a highlighted match meets the edge of the box, read from a
  screenshot at device pixel ratio 2 (inline-truncate#8, data-grid#148). On "Lomboc boat bookcase" narrowed from
  100 to 190px in end, middle and start-ellipsis layouts, and on "Sofas" in a fitted column, it fails when nothing is
  highlighted, a match paints past the box the text is cut to, a hidden or split match leaves the marker plain, a
  highlight is not drawn in the highlight foreground or holds light text, or Data Grid's 1px decoration (emulated in
  `scripts/highlight/page.html`) loses its pixel or its rounded corner on a side, or paints otherwise at the text's
  edge than in its middle. It also fails when the root's box or Inline Measure's width for it differs from
  a plain `block w-full min-w-0 truncate` root with a consumer's `px-2`, `mx-2`, `border` or `box-border`, and when
  measured truncation keeps another end of Latin or Arabic text, or draws the dots on another side, than CSS for the
  same props. Reports and the screenshot land in `artifacts/highlight/`.
- `scripts/harness.css`: the package's Tailwind utilities written out for the four browser harnesses, which have no
  Tailwind build; `src/harness-css.test.tsx` fails when a class the component renders has no rule there.

## Pins
- `@tanstack/oracles` and `fast-check` exact: another version can draw other histories from the same seed.
  `fast-check` stays on 4.x until `@tanstack/oracles` accepts 5: 0.0.11 has the peer range `^4.0.0` and imports exports that 5
  removed, so every suite fails to load.
- `@maxvyshniakov/package-kit` exact (from npmjs.org): each commit's gate is the kit its lockfile records. Raise it
  with each package-kit release, then run `lanefather hooks sync` (for `pre-push` and `reference-transaction`),
  `bunx package-kit hooks sync` (for package-kit managed hooks), and update the `@v<version>` workflow references in
  `.github/workflows/` (`package-kit check` fails until they match).
- Bun 1.5.0 (`packageManager`, package-kit's `actions/setup-bun`): 1.3.14 and older trust the compromised eMudhra
  chains. Keep the floor; it moves only with package-kit.
