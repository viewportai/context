---
name: github-issue-filing
description: File a well-formed GitHub issue (bug report, feature request or task) after checking it is not a duplicate. Use when the user asks to open, file, report or log an issue in a repository.
tools: [search_issues, create_issue, add_issue_comment]
---

# Filing an issue

A good issue lets a stranger reproduce the problem or understand the request without asking a single question.

## Steps

1. Search first: `search_issues` with `q: "repo:OWNER/REPO is:issue <key terms>"`. If an open match exists, add a comment there with `add_issue_comment` (new reproduction details, versions) instead of filing a duplicate. Tell the user which issue you used.
2. Draft the issue. Show it to the user before creating it if they have not already approved the text.
3. Create it with `create_issue`: `owner`, `repo`, `title`, `body`, and `labels` only if they exist in that repo and the user expects them.

## Bug report body

```markdown
**What happened**
`viewport lint skills/` exits 0 even when a skill has no description.

**Expected**
Non-zero exit and an error naming the skill.

**Reproduce**
1. mkdir -p skills/x && printf -- '---\nname: x\n---\n' > skills/x/SKILL.md
2. viewport lint skills/
3. echo $?  # prints 0

**Environment**
CLI 0.4.2, Node 22.12, macOS 15
```

## Feature request body

State the problem before the solution: who is blocked, what they do today, what would be better. One proposed API sketch is fine; a full design is not.

## Title rules

- Specific and searchable: "lint exits 0 when description is missing", not "lint bug".
- No "[BUG]" prefixes if the repo uses labels.

## Pitfalls

- Strip secrets, tokens, internal hostnames and customer data from logs before pasting.
- `assignees` and `milestone` need permissions the user may not have. Leave them out unless asked.
- One problem per issue. Split compound reports.
