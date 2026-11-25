# Tool schema sources

Every file in this directory was produced by `bench/corpus/fetch_tools.mjs`, which starts the server at the pinned
version over stdio and records the `tools/list` response verbatim. The only key added to each tool object is
`corpus_name` (equal to `name` for every tool in this snapshot; no two servers report the same name).
Fetched 2026-11-25. Token counts are o200k_base over compact JSON of name, description and inputSchema.

| Server id | Package | Version | Registry | License | Tools | Tokens | Source |
|---|---|---|---|---|---:|---:|---|
| brave-search | @modelcontextprotocol/server-brave-search | 0.6.2 | npm | MIT | 2 | 359 | https://github.com/modelcontextprotocol/servers-archived/tree/main/src/brave-search |
| context7 | @upstash/context7-mcp | 4.8.0 | npm | MIT | 2 | 1,192 | https://github.com/upstash/context7 |
| everything | @modelcontextprotocol/server-everything | 2.3.1 | npm | MIT (see note) | 16 | 1,995 | https://github.com/modelcontextprotocol/servers/tree/main/src/everything |
| fetch | mcp-server-fetch | 2026.11.18 | PyPI | MIT (see note) | 1 | 358 | https://github.com/modelcontextprotocol/servers/tree/main/src/fetch |
| filesystem | @modelcontextprotocol/server-filesystem | 2.4.0 | npm | MIT (see note) | 16 | 3,281 | https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem |
| git | mcp-server-git | 2026.11.18 | PyPI | MIT (see note) | 14 | 1,789 | https://github.com/modelcontextprotocol/servers/tree/main/src/git |
| github | @modelcontextprotocol/server-github | 2025.4.8 | npm | MIT | 26 | 4,446 | https://github.com/modelcontextprotocol/servers-archived/tree/main/src/github |
| google-maps | @modelcontextprotocol/server-google-maps | 0.6.2 | npm | MIT | 7 | 704 | https://github.com/modelcontextprotocol/servers-archived/tree/main/src/google-maps |
| memory | @modelcontextprotocol/server-memory | 2.2.1 | npm | MIT (see note) | 9 | 2,013 | https://github.com/modelcontextprotocol/servers/tree/main/src/memory |
| notion | @notionhq/notion-mcp-server | 2.6.1 | npm | MIT | 24 | 21,505 | https://github.com/makenotion/notion-mcp-server |
| playwright | @playwright/mcp | 0.0.86 | npm | Apache-2.0 | 25 | 4,638 | https://github.com/microsoft/playwright-mcp |
| sequential-thinking | @modelcontextprotocol/server-sequential-thinking | 2.2.0 | npm | MIT (see note) | 1 | 561 | https://github.com/modelcontextprotocol/servers/tree/main/src/sequentialthinking |
| slack | @modelcontextprotocol/server-slack | 2025.4.25 | npm | MIT | 8 | 832 | https://github.com/modelcontextprotocol/servers-archived/tree/main/src/slack |
| time | mcp-server-time | 2026.11.18 | PyPI | MIT (see note) | 3 | 584 | https://github.com/modelcontextprotocol/servers/tree/main/src/time |
| **total** | | | | | **154** | **44,257** | |

## How licenses were verified

- `@playwright/mcp`, `@notionhq/notion-mcp-server`, `@upstash/context7-mcp`: `license` in the published
  package.json and the LICENSE file inside the npm tarball (Apache-2.0, MIT, MIT).
- Archived reference servers (`server-github`, `server-slack`, `server-brave-search`, `server-google-maps`):
  `"license": "MIT"` in the published package.json (the tarballs ship no LICENSE file).
- PyPI servers (`mcp-server-git`, `mcp-server-fetch`, `mcp-server-time`): PyPI metadata `license: MIT` and the
  `License :: OSI Approved :: MIT License` classifier for the pinned version.
- **Note** on current reference servers (`server-filesystem`, `server-memory`, `server-sequential-thinking`,
  `server-everything`): package.json says `SEE LICENSE IN LICENSE` and the tarball has no LICENSE file. Each
  package README says "licensed under the MIT License". The repository LICENSE
  (github.com/modelcontextprotocol/servers) describes a transition from MIT to Apache-2.0, with new contributions
  under Apache-2.0. Either way the terms are permissive; we record MIT, as the package states.

## Attribution

Tool names, descriptions and input schemas are the work of their authors: the Model Context Protocol project
contributors (Anthropic and community), Microsoft (Playwright MCP), Notion Labs (Notion MCP server) and Upstash
(Context7). They are reproduced unmodified for benchmarking under the licenses above. Their text is not covered by
this repository's Apache-2.0 license beyond what those licenses allow.

## Placeholder environment

Some servers refuse to start without a credential variable even though listing tools needs no account.
For those, the fetch script sets the variable to the literal string `placeholder-not-a-real-credential`
(recorded per file as `placeholder_env`): github, slack, brave-search, google-maps, notion. No real credential
was used.
