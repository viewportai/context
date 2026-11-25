---
name: file-exploration
description: "Find your way around an unfamiliar directory: see what is allowed, list and search by name, read files efficiently. Use before answering questions about a local project or when the user asks where something lives on disk."
tools: [list_allowed_directories, list_directory, list_directory_with_sizes, directory_tree, search_files, get_file_info, read_text_file, read_multiple_files, read_file]
---

# File exploration

The filesystem server only works inside its allowed directories. Everything else fails.

## Steps

1. **Know the boundary.** Call `list_allowed_directories` once per session. Paths outside it will be refused, so do not guess.
2. **Get the shape.** `directory_tree` with `depth: 2` and `excludePatterns: ["node_modules", ".git", "dist", ".venv"]`. An unbounded tree of a real project can be enormous.
3. **Find by name.** `search_files` matches names and paths, never contents. Use `**/*.ts` for any depth, `*.md` for direct children only, `**/package.json` to find workspace packages.
4. **Read selectively.**
   - One file: `read_text_file`. For logs and long files use `head` or `tail` to read the first or last N lines.
   - Several related files: `read_multiple_files` with all paths in one call. Failures on one path do not fail the others.
   - Avoid `read_file`; it is deprecated in favor of `read_text_file`.
5. **Check metadata** with `get_file_info` when size or modification time matters (is this log current? is this file too big to read?).
6. Use `list_directory_with_sizes` with `sortBy: "size"` to find what is filling a folder.

## Example: "Where is the retry logic configured?"

1. `search_files` with `pattern: "**/*retry*"` under the project root.
2. If nothing obvious, `search_files` for `**/config*` and `**/*.yaml`.
3. `read_multiple_files` on the two or three candidates.
4. Answer with the path and the relevant lines.

## Pitfalls

- Content search is not available here. If the user needs grep, say so and narrow by filename instead.
- Reading a 50 MB file blows the context. Check size first or use `head`.
- Relative paths resolve against an allowed directory, not your idea of the cwd. Prefer absolute paths.
