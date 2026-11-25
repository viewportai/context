---
name: changelog-drafting
description: Draft release notes or a CHANGELOG entry from commits and merged pull requests since the last tag. Use when the user asks what changed in a release, wants a changelog section, or needs notes for a version bump.
tools: [list_pull_requests, read_text_file, edit_file]
requires: [repo-history]
---

# Changelog drafting

Release notes are for users of the software, not for the people who wrote it. Collect facts with `repo-history`, then write.

## Steps

1. Find the range. Use `git_log` to locate the last release commit or tag message, then `git_diff` or `git_log` for everything after it.
2. If the project uses pull requests, call `list_pull_requests` with `state: "closed"`, `base: "main"`, `sort: "updated"`, `direction: "desc"`. Merged PR titles are usually better summaries than commit subjects.
3. Group entries under Keep a Changelog headings: Added, Changed, Deprecated, Removed, Fixed, Security. Skip empty headings.
4. Rewrite each line for a user: what they can now do or what stopped breaking. "Fix crash when config file is empty (#412)" beats "handle None in loader".
5. Drop noise: CI tweaks, refactors with no behavior change, dependency bumps without user impact. Keep security bumps.
6. `read_text_file` the existing `CHANGELOG.md` to match its format, then insert the section at the top under `## [Unreleased]` or a new version heading with `edit_file`. Use `dryRun: true` first and show the diff if the user has not seen the text.

## Format

```markdown
## [1.6.0] - 2026-11-25

### Added
- `--json` flag on `lint` for machine-readable output (#431)

### Fixed
- Windows paths with spaces no longer break skill discovery (#428)
```

## Pitfalls

- Do not invent PR numbers. If a commit has no PR, leave the number off.
- Breaking changes go first and say what to change, not only that something changed.
- Version numbers come from the user or the release tool. Do not decide semver bumps silently.
