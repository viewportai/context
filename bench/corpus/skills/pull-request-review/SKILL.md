---
name: pull-request-review
description: "Review a GitHub pull request: read the description, changed files and existing discussion, then submit a review with line comments. Use when asked to review, approve, or request changes on a PR."
tools: [get_pull_request, get_pull_request_files, get_file_contents, get_pull_request_comments, get_pull_request_reviews, create_pull_request_review]
---

# Pull request review

A review should find real problems and say clearly whether the change can merge.

## Steps

1. **Context.** `get_pull_request` for title, description, base, head and the head commit SHA. If the description does not say why, that is your first comment.
2. **Existing discussion.** `get_pull_request_reviews` and `get_pull_request_comments`. Do not repeat points already raised; build on them or mark them resolved.
3. **The change.** `get_pull_request_files` lists every file with its patch. Read tests alongside the code they test.
4. **Surrounding code.** When a hunk calls something you cannot see, fetch it with `get_file_contents` using `branch` set to the PR's head ref. Reviewing a diff without its callers is how bugs get approved.
5. **Write the review** with `create_pull_request_review`:
   - `commit_id`: the head SHA from step 1, so comments attach to the code you read.
   - `event`: `APPROVE`, `REQUEST_CHANGES` or `COMMENT`. Use `REQUEST_CHANGES` only for problems that must be fixed before merge.
   - `comments`: each with `path`, `line` and `body`. Use `line` (file line number), not `position`, unless you are sure of diff positions.
   - `body`: a short summary: verdict, the top issues, anything you did not review.

## What to look for, in order

1. Correctness: wrong conditions, off-by-one, unhandled errors, races.
2. Security: injection, secrets in code, missing authorization checks.
3. Tests: does a test fail without this change?
4. API and naming: will callers understand it?
5. Style last, and only where the linter would not catch it.

## Comment tone

Specific and actionable: "This returns before closing `fh` when `parse` throws; wrap it in try/finally." Mark optional suggestions with "nit:".

## Pitfalls

- Never approve on behalf of the user without being asked to approve.
- Large PRs: say which files you reviewed if you could not read all of them.
- Generated files and lockfiles: skim, do not line-comment.

## Worked example

User: "Review PR 87 in acme/skillkit."

1. `get_pull_request` shows the title "Retry skill loading on transient errors", base `main`, head `feat/retry-load`, head SHA `b41c9e2`. The description says it fixes #201 but not how it was tested.
2. `get_pull_request_reviews` shows one earlier `COMMENT` review asking for a test. `get_pull_request_comments` shows the author replied "added in the second commit".
3. `get_pull_request_files` lists `src/loader.ts` (+48 -6), `src/errors.ts` (+12) and `test/loader.test.ts` (+60).
4. In `loader.ts`, the new loop retries on every error, including `SkillNotFoundError`. That error is permanent; retrying it three times only adds latency. You fetch `src/errors.ts` at `feat/retry-load` with `get_file_contents` to confirm there is a `transient` flag the loop could check.
5. The test only covers the success-after-one-retry path. Nothing checks that a permanent error fails fast.
6. You submit `REQUEST_CHANGES` with two line comments and this body:

> Good direction and the earlier test request is addressed. Two things before merge: the retry loop also retries permanent errors (loader.ts line 74), and there is no test for the fail-fast path. Everything else looks right. I did not review the docs change.

## Size and focus

Review effort should match risk, not line count. A 10-line change to authentication deserves more attention than a 400-line rename. When a PR mixes a refactor with a behavior change, ask the author to split it; reviewing both at once is how behavior changes slip through unnoticed.
