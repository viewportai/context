---
name: repo-status-and-commit
description: Inspect a local git working tree, stage exactly the intended changes and write a clean commit. Use when the user asks to commit, check what changed, unstage files, or tidy up before a commit.
tools: [git_status, git_diff_unstaged, git_diff_staged, git_add, git_reset, git_commit]
---

# Status and commit

Turn a messy working tree into one or more focused commits. Every call takes `repo_path`, the absolute path to the repository root.

## Steps

1. **Look before touching anything.** Call `git_status`. Note three groups: staged, modified but unstaged, untracked. If the tree is clean, say so and stop.
2. **Read the actual changes.** Call `git_diff_unstaged` for modified files and `git_diff_staged` if anything is already staged. Use `context_lines: 3` (the default) unless a hunk is hard to understand, then raise it to 10.
3. **Decide the commit boundaries.** One commit per logical change. A bug fix and an unrelated formatting pass are two commits. If the user asked for "commit everything", still mention when the diff mixes concerns.
4. **Stage precisely.** Call `git_add` with an explicit `files` list. Never stage `.env`, credentials, build output, editor swap files or large binaries unless the user named them. If you staged the wrong thing, `git_reset` unstages everything; then re-add the right files.
5. **Confirm the staged set.** Call `git_diff_staged` once more. What you see is what will be committed.
6. **Commit.** Call `git_commit` with a message in the project's style. If recent history uses conventional commits (`fix:`, `feat:`), follow it. Subject line under 72 characters, imperative mood, no trailing period. Add a body only when the reason is not obvious from the diff.
7. **Report.** Give the subject line and the file count. Run `git_status` if more groups remain.

## Message examples

- `fix(parser): handle empty frontmatter without throwing`
- `docs: explain the cache key in the README`
- `chore: bump eslint to 9.12`

Bad: `updates`, `WIP`, `fixed stuff`, a 200 character subject.

## Pitfalls

- `git_reset` here unstages **all** staged changes. It does not discard edits, but warn the user if they had carefully staged a partial set.
- Untracked files are not shown by the diff tools. Check `git_status` for them and ask before adding new top-level files.
- A huge unstaged diff in a lockfile usually means a dependency change. Commit the lockfile together with the manifest that caused it.
- Do not amend or rewrite history; these tools cannot, and the user did not ask.
- If a pre-commit hook rejects the commit, show the hook output and fix the cause rather than retrying the same commit.
