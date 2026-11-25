---
name: notion-comments-and-people
description: Read and add comments on Notion pages and blocks, and look up workspace users and the integration's own identity. Use when the user wants feedback left on a doc, open comments reviewed, or needs a person's Notion user ID.
tools: [API-retrieve-a-comment, API-create-a-comment, API-get-user, API-get-users, API-get-self]
---

# Notion comments and people

## Reading comments

`API-retrieve-a-comment` with a page or block ID as `block_id`. Results include unresolved comments with their author IDs and discussion threads. Page through with `start_cursor`.

Summarize by thread: what was asked, who asked, whether anyone answered.

## Adding a comment

`API-create-a-comment` with `parent: {"page_id": "..."}` and `rich_text` holding the message. Keep comments specific and anchored: quote the sentence you are responding to.

> On "We expect 2x throughput": what load test supports this? The October run showed 1.4x.

Comments notify the page's followers. Draft first unless the user gave the text.

## People

- `API-get-users` lists workspace members with IDs (paginate with `start_cursor`). Use it to resolve names for filters and mentions.
- `API-get-user` for one user's details by ID.
- `API-get-self` returns the integration's bot user. Useful when a write fails and you need to confirm which integration and workspace you are connected to.

## Pitfalls

- The integration needs the comment capability enabled; a 403 means the user must change integration settings, not that the page is missing.
- Guests may not appear in user lists.
- Do not collect or repeat email addresses unless the task needs them.
