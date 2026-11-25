---
name: pull-request-landing
description: "Get an approved GitHub pull request merged: check CI status, bring the branch up to date with its base, and merge with the right method. Use when the user says ship it, merge this PR, or asks why a PR is not mergeable."
tools: [list_pull_requests, get_pull_request, get_pull_request_status, update_pull_request_branch, merge_pull_request]
---

# Landing a pull request

Merging is a side effect on a shared branch. Confirm the user wants it merged now, then follow the checks.

## Steps

1. Find the PR. If the user gave a branch name, not a number, call `list_pull_requests` with `head: "owner:branch"` and `state: "open"`.
2. `get_pull_request`: check `mergeable`, `mergeable_state`, `draft` and the review state. A draft PR is not ready; stop and say so.
3. `get_pull_request_status`: all required checks must be `success`. If some are `pending`, report which and wait for the user. If any `failure`, report the check name and stop.
4. If the branch is behind its base, `update_pull_request_branch` with `expected_head_sha` set to the head SHA you just read. That guard prevents clobbering a push that landed in between. Updating restarts CI, so go back to step 3.
5. `merge_pull_request` with the repository's preferred `merge_method`:
   - `squash` for most feature branches: one clean commit on main.
   - `merge` when the branch history matters (release branches).
   - `rebase` only if the repo enforces linear history and commits are already clean.
   Pass `commit_title` as the PR title plus ` (#<number>)` for squash merges.
6. Report the merge commit SHA and the method.

## Pitfalls

- Never merge with failing required checks, even if asked casually. Explain the failure and ask for explicit confirmation.
- A 405 or 409 from merge means the state changed. Re-read the PR instead of retrying blindly.
- Do not delete the head branch; this toolset cannot, and the user may still need it.
