---
name: github-issue-triage
description: "Triage open GitHub issues: read new reports, label, assign, close duplicates and ask reporters for missing details. Use when the user wants to work through an issue backlog or clean up a repository's issues."
tools: [list_issues, get_issue, search_issues, update_issue, add_issue_comment]
---

# Issue triage

Goal: every open issue ends the session with a type label, an owner or a question back to the reporter, and duplicates closed.

## Steps

1. **Pull the queue.** `list_issues` with `state: "open"`, `sort: "created"`, `direction: "desc"`, `per_page: 30`. For "untriaged" queues, filter by the project's label (often `needs-triage`) with `labels`.
2. **Read each issue fully** with `get_issue`. Titles lie; the body and the reporter's environment details matter.
3. **Check for duplicates.** `search_issues` with a query like `repo:owner/name is:issue "error message fragment"`. Search both open and closed. A closed duplicate with a fix means the reporter may only need to upgrade.
4. **Classify.** One of: bug, feature request, question, docs. Add severity only for bugs: data loss and security first, crashes next, cosmetic last.
5. **Act** with `update_issue`:
   - Set `labels` (the full list; this call replaces labels, it does not append).
   - Set `assignees` only if the user told you who owns which area.
   - Close duplicates with `state: "closed"` after commenting.
6. **Comment** with `add_issue_comment` when you need information or closed something. Be specific: "Which version of the CLI, and does it reproduce with `--no-cache`?" beats "please provide more info".

## Duplicate comment template

> Thanks for the report. This looks like the same problem as #318, which was fixed in 2.4.1. Closing as a duplicate; if it still happens on 2.4.1 or later, reply here and we will reopen.

## Pitfalls

- `update_issue` with `labels` overwrites. Read current labels from `get_issue` first and send the union.
- Pull requests also appear as issues in some listings. Skip anything with a pull request link unless asked.
- Never close an issue only because it is old. Ask the user for a staleness policy.
- Security reports filed publicly: do not discuss details in a comment. Flag them to the user.
