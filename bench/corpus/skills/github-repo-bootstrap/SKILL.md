---
name: github-repo-bootstrap
description: Create a new GitHub repository or fork an existing one, then seed it with initial files in one commit. Use when the user wants a new repo set up, a template populated, or a fork to work in.
tools: [create_repository, fork_repository, push_files, create_or_update_file]
---

# Repository bootstrap

Creating a repository is visible to others. Confirm the name, owner and visibility before calling anything.

## New repository

1. `create_repository` with `name`, a one-line `description`, `private` as the user chose (default to private if unsure and ask), and `autoInit: true` so a default branch exists.
2. Seed it with `push_files` on the default branch: README, LICENSE, `.gitignore`, and any starter config, all in one commit with message `chore: initial scaffold`.
3. Report the URL and what was created.

## Fork

1. `fork_repository` with `owner`, `repo`, and `organization` if it should land in an org rather than the user's account.
2. Forks are created asynchronously. If an immediate follow-up call returns 404, wait briefly and retry once.
3. For a single follow-up edit, `create_or_update_file` on a new branch of the fork; for anything larger, use `github-remote-changes`.

## Minimal README

```markdown
# widgets

One sentence about what this is.

## Install
npm install widgets

## Usage
Short example.

## License
Apache-2.0
```

## Pitfalls

- Picking a license is the user's decision. Ask; do not default silently.
- Never push credentials, `.env` files, or private data into a new public repository.
- Names must be unique in the account. If creation fails with 422, suggest alternatives.
