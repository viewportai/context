---
name: file-organization
description: "Reorganize files on disk: move, rename and copy files, create folder structures, and clean up by size or age. Use when the user wants downloads sorted, a project restructured, or duplicates and large files tidied."
tools: [move_file, copy_file, create_directory, list_directory_with_sizes, get_file_info]
requires: [file-exploration]
---

# File organization

Moves are destructive to anyone relying on the old paths. Show the plan, get a yes, then execute.

## Steps

1. Survey with `file-exploration` first. `list_directory_with_sizes` with `sortBy: "size"` shows the biggest items; `get_file_info` gives modification times for age-based rules.
2. Write the plan as a table: source, destination, reason. Group by rule ("all PDFs from 2025 to Archive/2025").
3. Ask for confirmation unless the user already gave a precise instruction.
4. `create_directory` for every destination folder.
5. `move_file` for each item. It also renames: same folder, new name. Use `copy_file` when the original must stay, for example before risky edits.
6. Report what moved and anything skipped.

## Rules of thumb

- Never overwrite: `move_file` fails if the destination exists. Treat that as a signal, not something to work around. Rename with a suffix like `-2` only if the user agrees.
- Keep names portable: lowercase, hyphens, no spaces or colons if the files will move between operating systems.
- Dates in names should be ISO (`2026-11-25-invoice.pdf`) so they sort.

## Example plan

| From | To | Rule |
|---|---|---|
| Downloads/IMG_2041.HEIC | Photos/2026-11/IMG_2041.HEIC | photos by month |
| Downloads/invoice (3).pdf | Finance/2026/2026-11-03-invoice.pdf | invoices by year |

## Pitfalls

- There is no delete tool. If the user wants files removed, move them to a `_trash` folder and tell them.
- `copy_file` copies one regular file, not directories.
- Moving a project file can break imports. Ask before restructuring source code.
