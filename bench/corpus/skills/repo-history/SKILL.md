---
name: repo-history
description: "Answer questions about a local repository's past: who changed what, when a change landed, what a commit did, and how two branches differ. Use for archaeology, blame-style questions and comparing revisions."
tools: [git_log, git_show, git_diff, git_branch]
---

# Repository history

Use this when the question is about the past, not the working tree.

## Picking the tool

| Question | Tool |
|---|---|
| What happened recently, or between two dates? | `git_log` with `max_count`, `start_timestamp`, `end_timestamp` |
| What exactly did commit `abc123` change? | `git_show` with `revision: "abc123"` |
| What did a file look like at a revision? | `git_show` with `revision: "v1.4.0:src/config.ts"` |
| How does `feature` differ from `main`? | `git_diff` with `target: "main...feature"` |
| Which branches contain a fix? | `git_branch` with `branch_type: "all"` and `contains: <sha>` |

## Steps

1. Start narrow. `git_log` defaults to 10 commits. For "last week" questions, pass `start_timestamp: "1 week ago"` and raise `max_count` to 50 so the window, not the count, is the limit.
2. Scan subjects and authors, then open only the commits that matter with `git_show`. Reading every commit wastes context.
3. When comparing branches, prefer the three-dot form `main...feature`: it shows what `feature` added since it forked, which is what reviewers usually mean. The two-dot form `main..feature` compares the tips directly.
4. Quote short SHAs (7 characters) and dates in your answer so the user can verify.

## Example

User: "When did we drop Node 18 support?"

1. `git_log` with `max_count: 100`, scan for "node 18", "engines", "drop".
2. `git_show` on the candidate commit to confirm it touched `package.json` engines or the CI matrix.
3. Answer: "Commit 3f2c9a1 on 2026-08-14 by Dana removed 18 from the CI matrix and set engines to >=20."

## Pitfalls

- Relative dates are interpreted by git on the server's clock and timezone.
- `git_show` on a merge commit shows the combined diff, which can hide changes. Diff against the first parent with `git_diff` (`target: "<sha>^1..<sha>"`) if the result looks empty.
- Branch listings with `branch_type: "remote"` only reflect the last fetch.
