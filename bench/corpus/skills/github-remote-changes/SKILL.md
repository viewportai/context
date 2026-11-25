---
name: github-remote-changes
description: Change files in a GitHub repository directly through the API, on a new branch, and open a pull request. Use for small edits (docs fixes, config bumps, adding a file) when no local clone is available.
tools: [get_file_contents, create_branch, create_or_update_file, push_files, create_pull_request]
---

# Remote edits through the GitHub API

Use this when you cannot or should not clone. For anything bigger than a handful of files, a local clone with `repo-status-and-commit` is the better path.

## Steps

1. **Read the current file** with `get_file_contents` (`owner`, `repo`, `path`, `branch`). Keep the returned `sha`; updating an existing file requires it.
2. **Branch.** `create_branch` with a descriptive `branch` and `from_branch` set to the default branch. Never commit straight to `main` unless the user asked for exactly that.
3. **Write.**
   - One file: `create_or_update_file` with `path`, full new `content`, `message`, `branch`, and `sha` from step 1 when the file already exists.
   - Several files in one commit: `push_files` with a `files` array of `{path, content}`. It creates a single commit, which keeps history clean.
4. **Open the PR** with `create_pull_request`: `head` is your branch, `base` the default branch, `title` in the repo's style, `body` explaining what and why. Set `draft: true` if the user wants to look first.
5. Return the PR URL.

## Example

"Bump the Node version in CI to 22 in acme/widgets."

1. `get_file_contents` on `.github/workflows/ci.yml`, branch `main`.
2. `create_branch` `chore/ci-node-22` from `main`.
3. `create_or_update_file` with the edited YAML, message `ci: test on Node 22`, and the old `sha`.
4. `create_pull_request` head `chore/ci-node-22`, base `main`.

## Pitfalls

- Content is the whole file, not a patch. Fetch, edit, send the full text. Preserve trailing newlines.
- A stale `sha` fails the update. Re-fetch and reapply your edit.
- Binary files do not belong in this flow.
- Do not put secrets in committed files, even "temporarily".
