# Benchmark corpus

Inputs for the Viewport Context benchmark (DESIGN.md section 12). Everything here is public or written for this
repository. Nothing comes from any employer's code, prompts, schemas or evals.

| Path | What it is | Count |
|---|---|---|
| `tools/<server>.json` | Verbatim `tools/list` output of public MCP servers at pinned versions | 14 servers, 154 tools |
| `tools/SOURCES.md` | Package, version, license, source URL and token count per server; attribution | |
| `skills/<name>/SKILL.md` | Skills grouping those tools by job, written for this corpus | 36 |
| `tasks.yaml` | Scripted user requests with ground-truth skills and tool calls | 50 |
| `base_instructions.md` | A generic assistant system prompt (about 170 words) | 1 |
| `calibration/samples.jsonl` | Text samples for estimator calibration: `{id, kind, text}` | 70 |
| `fetch_tools.mjs` | Re-fetches `tools/` | |
| `check_corpus.py` | Validates the corpus and prints counts and token totals | |
| `calibration/build_samples.py` | Rebuilds `samples.jsonl` | |

Snapshot sizes (o200k_base): all 154 tool schemas as compact JSON (name, description, inputSchema) are 44,257
tokens; all 36 SKILL.md files are about 18,400 tokens. The Notion server alone is 21,505 tokens of the tool total,
because its schemas repeat a large `$defs` block per tool. That is real-world shape, not something we added.

## Tools

`fetch_tools.mjs` spawns each server with `npx -y <pkg>@<version>` or `uvx --from <pkg>==<version> <pkg>`, sends
`initialize` (protocol 2025-06-18), `notifications/initialized` and `tools/list` (following `nextCursor`) over
stdio JSON-RPC, and writes one file per server. Each file records `server`, `package`, `registry`, `version`,
`license`, `source_url`, `fetched_at`, the exact `command`, `protocol_version`, `server_info` and `tools`.

Tool objects are exactly what the server returned (including `annotations`, `title`, `outputSchema` or `execution`
when present). The only key we add is `corpus_name`, the unique name skills and tasks use. If two servers ever
report the same `name`, both become `<server>__<name>`; in this snapshot there are no collisions, so
`corpus_name == name` everywhere.

Servers that insist on a credential at startup get the literal placeholder `placeholder-not-a-real-credential`.
No real credential was used. Licenses and how each was verified are in `tools/SOURCES.md`.

Servers considered and left out: `@stripe/mcp` (its README marks the package deprecated and unmaintained, and it
requires a live API key), and `@modelcontextprotocol/server-puppeteer`, `chrome-devtools-mcp`,
`server-gitlab`, `server-postgres` and `server-redis` (they duplicate jobs already covered by Playwright, GitHub
and others, and the corpus was already inside the 80 to 200 tool target).

### Re-fetch

```bash
node bench/corpus/fetch_tools.mjs              # all servers (Node 22, uv on PATH)
node bench/corpus/fetch_tools.mjs git notion   # selected servers
uv run bench/corpus/check_corpus.py --tokens   # validate and count
```

To move a server to a newer version, change its `version` in `SERVERS`, re-verify the license, re-run, and update
`tools/SOURCES.md`. A version bump changes descriptions and schemas, so any committed benchmark result names the
corpus state it ran against.

## Skills

36 skills, one directory each. Frontmatter uses only `name`, `description` (what and when, 300 characters or
fewer), `tools` (corpus names) and, for 12 of them, `requires`. No skill sets `loading`; the benchmark arms decide
that. Bodies run 190 to 540 words with steps, examples and pitfalls, and every tool in the corpus is bound by at
least one skill. A few tools are deliberately shared by two skills (for example `get_file_contents`,
`read_text_file`, `convert_time`), as in real projects.

## Tasks

Each task is `{id, input, skills, tool_calls}`:

- `skills`: the 1 to 3 skills a competent agent has to choose. Skills that arrive through `requires` are not
  repeated, so a scorer should compare against the `requires` closure.
- `tool_calls`: one plausible ordered trajectory (1 to 6 calls). Every call is bound by the task's skills or their
  requirements; `check_corpus.py` enforces that.

The ground truth was written on 2026-11-25 before anything was measured. 41 tasks need one skill, 7 need two and 2 need three.
Domains: local git, GitHub, files, memory, reasoning, web and docs, maps and time, browser, Slack, Notion and MCP
client testing. Hosts, repos and people in the tasks are fictional (`example-shop.test`, `acme/skillkit`).

## Calibration samples

70 samples across seven kinds: `prose` (10), `markdown` (7), `json` (14: six tool schemas in compact and pretty
form plus two whole servers), `code` (6 TypeScript and Python snippets), `multilingual` (18 short original sentences
in Spanish, German, French, Japanese, Chinese, Korean, Russian, Arabic and Hindi), `numbers` (8: timestamps, SHAs,
UUIDs, versions, metrics) and `mixed` (7). Some samples are drawn from the corpus (skills, schemas, the head of
`tasks.yaml`), so rebuild them after a re-fetch: `python3 bench/corpus/calibration/build_samples.py`.

## Licenses

- Tool schemas: the licenses of their packages (MIT or Apache-2.0), listed with attribution in `tools/SOURCES.md`.
- Everything else in this directory (skills, tasks, base instructions, calibration text, scripts): written for this
  repository and covered by its Apache-2.0 license.
