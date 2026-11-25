---
name: branch-workflow
description: Create, switch and merge local git branches safely, and check where remotes point. Use when starting a feature branch, moving between branches, fast-forwarding main, or confirming which remote a repo pushes to.
tools: [git_create_branch, git_checkout, git_merge, git_branch, git_remote]
requires: [repo-status-and-commit]
---

# Branch workflow

Branch operations change what is checked out, so always know the state of the working tree first (see `repo-status-and-commit`).

## Start a branch

1. `git_status` must be clean or the user must accept carrying the changes over.
2. `git_branch` with `branch_type: "local"` to avoid reusing a name.
3. `git_create_branch` with `branch_name` and, when the user named one, `base_branch` (a branch or a commit). Naming: `fix/<short-topic>`, `feat/<short-topic>`, lowercase, hyphens.
4. `git_checkout` the new branch. Creating does not switch.

## Merge

`git_merge` is fast-forward only by default and refuses a dirty tree. That is the safe default; keep it.

1. Check out the branch that should receive the changes (usually `main`).
2. `git_merge` with `source_branch: "feat/x"`.
3. If it fails because the branches diverged, tell the user and offer two options: allow a merge commit (`fast_forward_only: false`) or rebase the feature branch outside this toolset. Do not pick for them.
4. A conflicting merge is aborted automatically and leaves the repo unchanged. Report the conflict; do not attempt manual resolution with these tools.

## Remotes

`git_remote` lists fetch and push URLs. Use it before telling a user where a branch "will go". Embedded credentials are redacted in the output; never try to recover them.

## Pitfalls

- `git_checkout` with uncommitted changes that conflict will fail. Commit or ask first.
- Deleting branches is not available here. Say so instead of improvising.
- Nothing in this skill pushes. Publishing is a separate step the user must ask for.
