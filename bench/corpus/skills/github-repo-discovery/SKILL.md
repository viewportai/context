---
name: github-repo-discovery
description: Find repositories, code, people and recent activity on GitHub. Use when the user wants examples of how a library is used, the canonical repo for a project, who maintains something, or what changed recently on a remote branch.
tools: [search_repositories, search_code, search_users, list_commits, get_file_contents]
---

# GitHub discovery

Search is cheap; reading is expensive. Narrow with qualifiers before opening files.

## Query patterns

- Repositories: `search_repositories` with `query: "mcp server language:typescript stars:>200"`. Sort mentally by stars and recent pushes; abandoned forks rank surprisingly high.
- Code: `search_code` with `q: "createSkillRegistry language:ts"` or `q: "filename:pyproject.toml viewport-context"`. Add `repo:owner/name` or `org:name` to stay focused.
- Users: `search_users` with `q: "location:Berlin language:rust followers:>100"`.

## Steps for "how do people use X?"

1. `search_code` for the import or call site, scoped by language.
2. Pick three to five results from different repositories, preferring maintained ones.
3. `get_file_contents` for each file to see the surrounding code, not just the matching line.
4. Summarize the common patterns with one short snippet each and link the sources.

## Steps for "what changed recently?"

1. `list_commits` with `owner`, `repo`, optionally `sha` for a branch, `perPage: 20`.
2. Open the interesting files with `get_file_contents` at that branch if the commit message is not enough.

## Pitfalls

- Code search covers default branches of indexed repos only; absence of results is weak evidence.
- Rate limits are tight on search endpoints. Batch your thinking, not your calls.
- Respect licenses when quoting code: short excerpts with a link, not whole files.
