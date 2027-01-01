# Issue tracker

- Tracker: GitHub Issues in `maxvyshniakov/inline-truncate`.
- Language: write issue titles, bodies, and comments in English.

## Commands
- List open issues: `gh issue list --repo maxvyshniakov/inline-truncate --state open`
- Read an issue: `gh issue view <N> --repo maxvyshniakov/inline-truncate --comments`
- Create an issue: `gh issue create --repo maxvyshniakov/inline-truncate --title "<title>" --body "<body>"`
- Comment: `gh issue comment <N> --repo maxvyshniakov/inline-truncate --body "<body>"`
- Close: `gh issue close <N> --repo maxvyshniakov/inline-truncate --comment "<reason>"`
- Dependencies: reference blocking or parent issues in the body (`Depends on #N`, `Part of #N`).

## Branches & reconciliation (`.lanefather.toml`)
- The default branch is `main` (public repository) and everyday work lands on `dev`, so `Fixes #N` closes an issue automatically when `dev` ships to `main`.
- `[tickets]` sets `outcomes = "required"`: every push mentioning `#N` in a commit message must declare an explicit outcome trailer — `Fixes #N` when the issue is done, or `Refs #N` for partial work or context. After pushing partial work with `Refs #N`, comment on the issue with what remains (and keep an itemized `- [ ]` task list in the issue body).
- Run `lanefather tickets --check` before release to catch drift between commits and open GitHub issues.
