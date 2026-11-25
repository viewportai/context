---
name: file-editing
description: "Make precise edits to local text files: targeted replacements with a preview, full rewrites, appends to logs, and new files in new folders. Use when the user asks to change, fix, create or append to a file on disk."
tools: [read_text_file, edit_file, write_file, append_file, create_directory]
---

# File editing

Prefer the smallest edit that does the job. A targeted `edit_file` is reviewable; a full `write_file` is not.

## Choosing the call

| Situation | Call |
|---|---|
| Change a few lines in an existing file | `edit_file` |
| Create a new file, or replace a generated file entirely | `write_file` |
| Add lines to the end of a log, CSV or notes file | `append_file` |
| Make sure a folder exists before writing | `create_directory` (creates parents too) |

## Steps for an edit

1. `read_text_file` the file. You need the exact current text.
2. Build `edits` as `{oldText, newText}` pairs. Copy `oldText` from what you read, including enough surrounding lines to be unique. Edits apply in order, each to the result of the previous one.
3. Call `edit_file` with `dryRun: true` and check the diff. If it touched the wrong place, extend `oldText`.
4. Call again with `dryRun: false` (or omit it).
5. If any edit has no match, nothing is written and the error shows nearby numbered lines. Copy the real text from there and retry.

## Example

Change a timeout from 30 to 60 seconds:

```json
{
  "path": "/srv/app/config.yaml",
  "edits": [{ "oldText": "  timeout_seconds: 30", "newText": "  timeout_seconds: 60" }]
}
```

## Pitfalls

- `write_file` overwrites without asking. Never use it on an existing file you have not read, and never to make a one-line change.
- Whitespace inside a line must match exactly. Leading indentation is forgiven only when matching whole lines.
- `append_file` does not add a newline for you. End your content with `\n` and make sure the file already ended with one.
- Keep the file's existing style: indentation, quotes, line endings, trailing newline.
