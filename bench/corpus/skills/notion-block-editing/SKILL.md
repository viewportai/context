---
name: notion-block-editing
description: "Edit Notion content at the block level: list a page's blocks, append blocks at a position, update or delete individual blocks such as to-dos and callouts. Use when Markdown editing is too coarse, for example ticking checkboxes or inserting after a specific block."
tools: [API-get-block-children, API-patch-block-children, API-retrieve-a-block, API-update-a-block, API-delete-a-block]
requires: [notion-page-writing]
---

# Notion block editing

Use blocks for surgical changes. For general writing, Markdown via `notion-page-writing` is simpler.

## Steps

1. `API-get-block-children` with the page ID as `block_id`, `page_size: 100`. Follow `start_cursor` if `has_more` is true. Nested content (toggles, columns) needs another call per parent block.
2. Identify the target block by type and text. Keep its `id`.
3. Act:
   - Append: `API-patch-block-children` with `children` (block objects) and optionally `after` set to a sibling block ID to insert at a position instead of the end.
   - Update: `API-update-a-block` with `block_id`, the block `type` key and its new content. For a to-do: `{"to_do": {"checked": true}}`.
   - Delete: `API-delete-a-block`. It moves the block to trash. Confirm first for anything non-trivial.
   - Inspect one block: `API-retrieve-a-block`.

## Example: tick off an action item

1. List children of the meeting page.
2. Find the `to_do` block whose text starts with "Lee: write the migration runbook".
3. `API-update-a-block` with `to_do.checked: true`.

## Block object example

```json
{ "type": "callout", "callout": { "rich_text": [{ "type": "text", "text": { "content": "Freeze starts Dec 15" } }], "icon": { "emoji": "🧊" } } }
```

## Pitfalls

- Appending more than 100 blocks at once fails. Batch.
- A block's type cannot be changed by update. Delete and recreate.
- Synced blocks and child databases have special rules. Leave them alone unless asked.
