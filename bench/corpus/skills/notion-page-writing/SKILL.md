---
name: notion-page-writing
description: Find, read, create, rewrite, rename and move Notion pages using Markdown. Use when the user wants meeting notes written up in Notion, a doc updated, a page created under a parent, or pages reorganized.
tools: [API-post-search, API-retrieve-a-page, API-retrieve-page-markdown, API-update-page-markdown, API-post-page, API-patch-page, API-move-page]
---

# Notion pages

Working in Markdown is far cheaper than block JSON. Use the Markdown endpoints for content and the page endpoints for metadata.

## Find

`API-post-search` with `query` matching the title. Add `filter` with `value: "page"` and `property: "object"` to skip databases. Results are sorted by last edit by default. The integration only sees pages shared with it; if a page is missing, ask the user to share it.

## Read

`API-retrieve-page-markdown` with `page_id` for the content. `API-retrieve-a-page` returns the page object instead: title, parent, properties, timestamps and URL. Use it to confirm you have the right page or to read its properties. Read before you write, every time.

## Update content

`API-update-page-markdown` with `page_id` and `type`:

- `update_content` for targeted find-and-replace edits. Best for small changes; leaves the rest untouched.
- `replace_content` to overwrite the page. Only for pages you own end to end, such as a generated report. Setting `allow_deleting_content` lets it remove child pages and databases; leave it off unless the user explicitly wants that.
- `insert_content` and `replace_content_range` are deprecated; avoid them.

## Create

`API-post-page` with `parent` (`{"page_id": "..."}` for a sub-page) and `properties` holding the `title`. Add content in the same call with `children`, or create first and fill with `API-update-page-markdown`.

## Metadata and moves

- `API-patch-page` for title, icon, cover or `in_trash` (archive). Archiving is reversible; still confirm.
- `API-move-page` with a new `parent` to reorganize.

## Meeting notes template

```markdown
# Weekly sync, 2026-11-25
**Attendees:** Ana, Lee, Sam
## Decisions
- Ship the importer behind a flag on Dec 2.
## Action items
- [ ] Lee: write the migration runbook (Fri)
## Notes
- Import errors down 40% after the parser fix.
```

## Pitfalls

- Notion IDs are UUIDs; copy them from search results, do not reconstruct from URLs by hand unless you strip the slug correctly.
- 429 means rate limited. Back off; do not hammer.
- Database rows are pages too, but their properties follow the database schema. Use `notion-database-queries` for those.
