# Viewport Context: design

Status: v0.1.0 built in TypeScript and Python, released 2026-11-29. This document is the design and its decision record: sections
0 to 19 describe the system as built, and the [decision log](#decision-log) at the end records what changed while
building it and why. Context depends on [Viewport Core](https://github.com/viewportai/core) (tools, middleware, the
event sink, YAML, schemas). Research was done on 2026-11-25 against official docs and package source; versions and links
are in [Appendix A](#appendix-a-research-notes-2026-11-25).

---

## 0. One paragraph

Agents get worse and more expensive as you hand them more tools and instructions. Viewport Context lets an agent
start small and grow on demand. You write skills as folders with a `SKILL.md` (the open Agent Skills format, plus a
few optional fields). The agent sees a short catalog and one tool, `load_skill`. When it loads a skill, that skill's
instructions arrive and its tools become callable on the next step, and nothing else does. Every prompt is assembled
inside a token budget, in a deterministic order that keeps the provider's prompt cache warm. It works with any agent
stack, native in Python and TypeScript, and every load is an event you can test.

---

## 1. Quickstart

The quickstart shows the whole idea with no model and no API key; it is in the README and in `examples/ts/quickstart`
and `examples/python/quickstart`, which assert every value the README shows. `session.call` is the single dispatch path
every adapter uses, so calling `load_skill` from code is literally what happens when the model calls it. `call` is async
in both languages because core tools are.

### With your stack (needs a model API key)

Every adapter subpath exports one function, `with_skills` / `withSkills`, that takes the shared registry and returns
the framework's own composition unit. The registry is immutable and safe at module scope; the adapter rebuilds the
per-conversation `Session` from the framework's state on every run (section 3.3), so one agent serves every user.

```ts
// Vercel AI SDK 7: spreads tools, activeTools and a composed prepareStep
import { withSkills } from "@viewportai/context/ai-sdk";
const result = await generateText({ model, prompt, stopWhen: isStepCount(10), ...withSkills(skills) });
```

```python
# LangChain v1 / LangGraph: a middleware; loaded skills live in graph state and survive checkpoints
from viewportai.context.langgraph import with_skills
agent = create_agent(model, middleware=[with_skills(skills)])

# OpenAI Agents SDK: an agent clone whose tools enable per turn; the run context carries the session
from viewportai.context.openai_agents import run_options, with_skills
result = await Runner.run(
    with_skills(skills, agent), "My order arrived damaged.", context=skills.session(), run_config=run_options(skills)
)

# Pydantic AI: a toolset that grows as skills load
from viewportai.context.pydantic_ai import with_skills
agent = Agent(model, toolsets=[with_skills(skills)])
```

### The skill file

```markdown
---
name: refunds
description: Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.
tools: [lookup_order, issue_refund]
requires: [support-voice]
---
# Refunds

1. Look up the order. Never refund an order you have not looked up.
2. Refunds over $100 need a human: say so and stop.
...
```

`name`, `description` and the body are plain Agent Skills, so the same folder works in Claude Code, Codex, Cursor,
VS Code and every other client that reads `SKILL.md`. `tools` and `requires` are Viewport's additions (section 4).
Tool names are wire names (`Tool.name`), never variable names.

---

## 2. Why, and what we beat

Tool schemas, not instructions, dominate most agent prompts, so binding only the tools of loaded skills is where the
saving comes from; the offline benchmark (section 12, `bench/RESULTS.md`) measures it on public tool schemas instead of
asserting a number. The research (Appendix A, checked 2026-11-25) shows the ecosystem has the pieces but nobody ships
them together:

| | Skills catalog + on-demand load | Tools bound to skills | Token budget with eviction policy | Cache-stable assembly | Python and TS, same spec | Testable (fakes, events) |
|---|---|---|---|---|---|---|
| Claude Code / Agent SDK | yes (filesystem only) | no (`allowed-tools` pre-approves, does not bind) | catalog only (1% of window) | internal | SDK only, CLI-bound | no |
| Codex | yes | no | catalog only (2%) | internal | n/a | no |
| LangChain deepagents | yes | yes (`metadata.include_tools`) | no | no | Python only | partial |
| Mastra Workspace skills | yes | no | no | no | TS only | partial |
| Pydantic AI `Capability(defer_loading=True)` | yes (`load_capability`) | yes | no | no | Python only | yes (`TestModel`) |
| Vercel AI SDK 7 `HarnessAgent` skills, `toolSearch()` | yes (no filesystem loader) | tools via search | no | partial | TS only | yes (mock models) |
| Microsoft Agent Framework | yes (`load_skill`) | no | no | no | Python, C# | partial |
| langgraph-bigtool, LlamaIndex tool retrieval | tools only, no skills | n/a | no | no (re-binds per turn) | Python | no |
| Anthropic tool search, MCP | tools only | n/a | no | yes (Anthropic) | n/a | no |
| **Viewport Context** | yes, any source | yes, per stack, cache-aware | yes, per section, fail closed | yes, by construction and testable | yes, conformance-pinned | yes |

What we do that nobody else does:
1. **Binding, not just disclosure.** A skill's tools are not in the model's tool list until the skill loads, and a
   call to an unbound tool fails closed with a useful message. This is where the context saving comes from: tool
   schemas, not instructions, dominate most agent prompts.
2. **Cache-aware binding per provider.** On Anthropic we declare bound tools with `defer_loading` and surface them
   with `tool_reference` blocks, so by construction loading a skill never changes the declared tools or the cached
   prefix. On OpenAI we can keep the full list stable and restrict with `allowed_tools`. Elsewhere we append in load
   order. The choice is explicit and measured offline (section 6.5, section 12).
3. **Budgets as values.** Every prompt reports tokens per section against a `ContextBudget`. Over budget is a result
   with a reason, not a surprise 400. Required content is never silently dropped.
4. **Prefix stability you can assert.** `expect(a).toSharePrefixWith(b)` in a unit test catches the timestamp
   someone put in the system prompt before it costs money in production.

---

## 3. Concepts

| Concept | What it is | Python | TypeScript |
|---|---|---|---|
| **Skill** | One unit of capability: name, description, instructions, bound tool names, resources, loading rules. Immutable value, content-hashed | `Skill` | `Skill` |
| **SkillRegistry** | An immutable, validated set of skills, the tools they bind, and session defaults (budget, counter, expose, router). Shared across sessions, threads and requests | `SkillRegistry` | `SkillRegistry` |
| **SkillSource** | Where skills come from: a directory (default), inline definitions, a package, later remote | `SkillSource` | `SkillSource` |
| **Session** | Per-conversation state: which skills are loaded, in what order, pinned to which content hash. Small, serializable, rebuildable from the transcript | `Session` | `Session` |
| **Loading strategy** | How a skill enters a session: `always`, `model` (via `load_skill`), `router`, `trigger`, `manual` | `loading=` | `loading:` |
| **Tool binding** | The rule that a skill's tools are visible and callable only while it is loaded | `session.guard` | `session.guard` |
| **ContextBudget** | Input-token limits for the assembled request: total and per section | `ContextBudget` | `ContextBudget` |
| **Prompt** | The result of `session.prompt()`: ordered sections, tools, token report, cache breakpoints, prefix hashes. Pure value | `Prompt` | `Prompt` |
| **Section** | One block of a prompt with a `tier` (`static`, `session`, `turn`), a priority and a token count | `Section` | `Section` |
| **TokenCounter** | Pluggable counter. Default is a fast, deterministic estimator pinned by conformance vectors | `TokenCounter` | `TokenCounter` |
| **Router** | Picks skills for an input before the first model call (keyword/BM25 built in; embedding and model routers pluggable) | `Router` | `Router` |
| **Renderer** | Turns a Prompt into a provider request shape (Anthropic, OpenAI, Gemini, generic) | `prompt.render(...)` | `prompt.render(...)` |

### 3.1 Skill

```yaml
# The parsed shape (wire keys are snake_case)
name: refunds
description: Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.
instructions: "# Refunds\n\n1. Look up the order..."   # the SKILL.md body
tools: [lookup_order, issue_refund]
requires: [support-voice]
loading: model              # always | model | router | trigger | manual
triggers: []                # Matchers (core) evaluated against the user input or events
priority: 50                # 0..100, orders eviction and truncation of everything that is not required
budget: 1500                # max tokens for this skill's instructions (lint error above it)
resources: [references/policy.md, assets/rates.csv]   # discovered, never loaded until asked for
scripts: [scripts/check.py] # discovered and listed; Viewport never executes them (section 15)
license: Apache-2.0
compatibility: null
metadata: {}
location: skills/refunds/SKILL.md
hash: sha256:9f2c...        # canonical content hash (frontmatter + body + resource list)
tokens: { catalog: 31, instructions: 412, tools: 268 }   # counted once per registry with its counter
```

Skills are values. The registry computes their token counts once with its counter and caches them by `hash`
(`SkillCache`).

### 3.2 SkillRegistry

```python
skills = context.load_skills("skills/", tools=[...], budget=8_000)       # default source: skills/*/SKILL.md
skills = context.load_skills(context.from_dir("skills/", "vendor/skills/"), tools=toolset)
skills = context.SkillRegistry([context.Skill(name="x", description="...", instructions="...")])  # inline
small = skills.configure(budget=4_000, expose="deferred")                # new registry, same skills, new defaults
```

```ts
const skills = await loadSkills("skills", { tools, budget: 8_000 });
const skills = await loadSkills([fromDir("skills"), fromDir("vendor/skills")], { tools });
const skills = new SkillRegistry([defineSkill({ name: "x", description: "...", instructions: "..." })]);
const small = skills.configure({ budget: 4_000, expose: "deferred" });
```

Session defaults live on the registry (`budget`, `counter`, `expose`, `router`, `always`, `required`, `catalog`,
`on_over_budget`), so adapters only ever need the registry, and `configure()` derives variants without copying
skills. Values not given come from config (section 7b), then defaults.

Load-time validation is strict and collects every problem into one `SpecError` with file,
line and path: unknown keys (with "did you mean"), a `tools` entry with no registered tool, a `requires` cycle, a name
that does not match its directory, two skills with one name across sources (error unless `on_conflict="last_wins"`),
a body over the skill's `budget`. `tools` accepts core `Tool` objects or native framework tools (each adapter knows
how to convert; section 8). Python also accepts plain typed functions (name from `__name__`). TS accepts an array of
tools, or a record keyed by wire name (`{ lookup_order: tool(...) }`, the AI SDK convention); a record key that
disagrees with the tool's own `name` is a load error.

`skills.lint()` returns the same issues as data, and `viewport-context lint` prints them (section 11).

### 3.3 Session

```python
session = skills.session()                         # fresh, registry defaults
session = skills.session(budget=4_000)             # override a default for this conversation
session = skills.session(state=saved)              # resume from explicit state
session = skills.session(messages=history)         # or rebuild from the transcript
saved = session.state                              # JSON-safe SessionState
```

`SessionState` is plain data: `{ v: 1, loaded: [{ name, hash, via, turn }], registry: <hash> }`.

**The transcript is the state.** Every load the model makes is a `load_skill` tool call and result in the
conversation, and triggers are deterministic functions of the conversation. So
`skills.session(messages=history)` reconstructs the session from any message list (Anthropic, OpenAI, AI SDK,
LangChain shapes) with no extra storage. Router picks and code loads are not in the transcript; adapters persist
those in the framework's state (LangGraph state key, run context, `runtimeContext`) or the host passes `state=`.
The registry holds no per-session state, so one registry serves every request in a process.

API:
- `prompt(input=None, *, messages=None, extra=None)`: build the next request (3.7). Pure.
- `call(name, **args)` (TS `call(name, args)`): the one dispatch path. Runs `load_skill`, `read_skill_resource` or any
  bound tool through the guard, records loads, emits events, returns a `ToolResult` value (`ok`, `content`,
  `refused`, `error`). Async in both languages, because core tools are async in both.
- `load(name)` / `unload(name)`: code-path state changes (`via: manual`). Synchronous, in memory, atomic, idempotent.
- Read-only: `loaded` (list of `LoadedSkill`, each compares equal to its name), `tool_names`, `catalog`, `stale`,
  and `"refunds" in session`.

**Values versus exceptions**: when the model asks for something wrong (`load_skill` with an unknown
or hidden name, an over-budget load, an unbound tool) the result is a value the model can read and recover from.
When code does (`session.load("typo")`), it raises `SkillNotFound`.

`load_skill` results carry a `LoadResult`:

```yaml
status: loaded          # loaded | already_loaded | over_budget | not_found | not_allowed
skill: refunds
tokens: 680             # instructions 412 + tool schemas 268, as counted against the budget
tools: [lookup_order, issue_refund]
also_loaded: [support-voice]   # via requires, in dependency order
evicted: []                    # only with on_over_budget: "evict" (section 6.4)
message: null                  # a model-readable explanation when status is not loaded
```

`not_allowed` means the skill exists but this session may not load it: from the model, `loading: manual` skills and
skills outside a session `allow=[...]` list; from code (`session.load`), skills outside `allow`. They are also absent from the catalog and the enum. `LoadResult` is
provider-neutral; the renderer turns it into provider blocks (for example `tool_reference` under `expose: "deferred"`,
section 6.5).

### 3.4 Loading strategies

| Strategy | Who decides | Where the instructions go | Typical use |
|---|---|---|---|
| `always` | You, up front | `static` tier of the system prompt | Voice, safety rules, the skills every task needs |
| `model` (default) | The model, by calling `load_skill` | The `load_skill` tool result, in the transcript | Most skills. The Agent Skills default |
| `router` | A `Router`, on the first input of a session | `session` tier | Large catalogs where you want zero wasted turns |
| `trigger` | Core `Matcher`s on the user input or on events (`tool_called`) | `session` tier | Deterministic rules: "if the input mentions an order id, load orders" |
| `manual` | Your code only (`session.load`) | `session` tier | Skills hidden from the catalog and the model |

A session can mix them. `skills.configure(always=["support-voice"], router=context.keyword_router(top_k=2))` sets
them for every session. The Claude Code field `disable-model-invocation: true` is honored as `loading: manual`, so
folders shared with Claude Code mean the same thing in both.

`requires` loads dependencies first, in topological order, through the same strategy as the requester. `trigger` uses
the core Matcher engine, so a trigger reads exactly like a Viewport Evals expectation or a HITL policy condition:

```yaml
triggers:
  - input: { regex: "\\b[A-Z]-\\d{4}\\b" }        # an order id in the user's message
  - tool_called: lookup_order                     # after the model used a related tool
```

**Large catalogs.** The `load_skill` schema lists loadable names in an `enum`, which is exact but grows with the
catalog and does not degrade like catalog text. Above `catalog_limit` skills (default 64) the registry switches to
search mode: the catalog shows only `always` skills and a count, and a `search_skills(query)` tool (the built-in BM25
keyword router, deterministic and offline) returns the top matches with descriptions; `load_skill` then takes a plain
string. Mastra and AI SDK `toolSearch()` showed the pattern; we keep it inside the same budget and event model.

### 3.5 Tool binding

A skill names the tools it binds. A tool may be bound by several skills; it is visible while any of them is loaded.
Tools bound by no skill are **ambient**: always visible (pass `ambient=[...]`, or every unbound tool when
`unbound="ambient"`; the default is `unbound="error"` so a typo cannot silently expose a tool).

Binding is enforced in two places, so it holds even when a framework insists on registering every tool up front:
1. **Visibility.** The adapter shows the model only bound tools (section 8 explains how per stack).
2. **Execution.** `session.guard` is a core `ToolMiddleware` that wraps every bindable tool, and `session.call`
   always goes through it. A call to a tool whose skill is not loaded returns a refused `ToolResult` the model can act
   on (`"issue_refund is not available. Load the refunds skill first."`) and never runs the tool. It composes with
   HITL's gate in any order.

### 3.6 ContextBudget

```python
context.ContextBudget(input_tokens=8_000)                               # same as budget=8_000
context.ContextBudget(input_tokens=16_000, sections={"catalog": 1_500, "skills": 6_000})
```

```ts
{ input_tokens: 16_000, sections: { catalog: 1_500, skills: 6_000 } }   // wire shape, snake_case
```

- `input_tokens` (core `Budget` key, so the meaning is the same everywhere): the most the next request's input may
  contain. A bare number means this.
- `sections`: caps per section kind (`instructions`, `catalog`, `skills`, `tools`, `resources`, `messages`, or any
  custom section id).

**What is counted.** Everything Context produces, wherever it ends up: system sections, tool schemas, and the
instructions of every skill the model loaded (the session knows exactly what it returned from `load_skill`, so it
counts those tokens even though they live in the transcript). When the host passes `messages=` to `prompt()`, the
rest of the conversation is counted too, and `load_skill` results inside it are recognized and not double counted.
Without `messages`, the budget covers Context's share only, and `prompt.budget` says so (`scope: "context"` versus
`"request"`). Leave room for output yourself (set `input_tokens` below the model's window).

### 3.7 Prompt

`session.prompt(input, messages=..., extra=...)` is pure: same registry, same state, same arguments, same bytes.
`input` is the new user message: it feeds routers and triggers, and renderers emit it as the last user message. It
never goes into the system prompt. `extra` takes caller sections (retrieved snippets, the date) placed in the `turn`
tier. It returns a `Prompt`:

```yaml
sections:                      # in render order
  - { id: instructions, tier: static, tokens: 220, priority: 100 }
  - { id: skill:support-voice, tier: static, tokens: 180, required: true }   # loading: always
  - { id: catalog, tier: static, tokens: 290, priority: 100 }
  - { id: skill:refunds, tier: session, tokens: 412, priority: 50 }         # router/trigger/manual loads
  - { id: date, tier: turn, tokens: 9 }                                     # from extra
tool_names: [load_skill, lookup_order, issue_refund]
deferred_tool_names: [search_docs, draft_reply, ...]   # for renderers that support deferral
tokens: 1_184
budget: { input_tokens: 8_000, used: 1_184, remaining: 6_816, ok: true, scope: context, sections: {...} }
breakpoints: [catalog, skill:refunds]             # where a renderer should place cache markers
prefix: { static: sha256:..., session: sha256:... }
dropped: []                                       # sections removed by the truncation policy, with reasons
```

Plus `system` (string), `tools` (core `Tool` objects), `render(provider, **options)`, `shares_prefix_with(other)` /
`sharesPrefixWith(other)`, and `explain()` (a human table used by the CLI, the `repr`, and test failure messages).
`prompt.budget` prints as `1,184 / 8,000 tokens (ok)`.

---

## 4. Skill spec v1 (`context/skill/v1`)

A strict superset of the Agent Skills `SKILL.md` frontmatter (agentskills.io/specification, checked 2026-11-25).
Every valid Agent Skill is a valid Viewport skill with no changes.

### 4.1 Agent Skills fields (unchanged)

| Field | Rule (from the spec) |
|---|---|
| `name` | Required. 1-64 chars, `[a-z0-9-]`, no leading/trailing/double hyphen, equals the directory name |
| `description` | Required. 1-1024 chars. What it does and when to use it |
| `license` | Optional, free text |
| `compatibility` | Optional, 1-500 chars |
| `metadata` | Optional map of string to string |
| `allowed-tools` | Optional, experimental, space-separated. Read and preserved; Viewport does not enforce it (it is a host permission concept, not binding) |

Layout: `SKILL.md` required; `scripts/`, `references/`, `assets/` and other files optional. Viewport discovers them
as `resources` and `scripts` (level 3 of progressive disclosure) without reading them.

### 4.2 Viewport fields (all optional)

| Field | Type | Default | Meaning |
|---|---|---|---|
| `tools` | list of tool names | `[]` | Tools bound to this skill (section 3.5) |
| `requires` | list of skill names | `[]` | Skills loaded first, in order |
| `loading` | `always` \| `model` \| `router` \| `trigger` \| `manual` | `model` | How the skill enters a session |
| `triggers` | list of `{ input: Matcher }` \| `{ tool_called: name }` | `[]` | For `loading: trigger` (and as hints for routers) |
| `priority` | integer 0-100 | `50` | Eviction and truncation order; `always` skills default to `90` |
| `budget` | integer | none | Max tokens for the instructions; lint error above it |
| `version` | string | none | Free-form, shown in events. The content `hash` is what pins a session |

Keys are snake_case except the inherited `allowed-tools` (Viewport-defined keys are snake_case; we do
not rename the spec's key).

### 4.3 Portability

Claude Code ignores unknown frontmatter keys, so a Viewport skill works there unchanged. Two consumers are strict:
the `skills-ref` reference validator, and the claude.ai and Skills API uploads (Anthropic and OpenAI), which reject
any key outside the six spec fields. So:

- The loader also reads the same Viewport fields from a sidecar `agents/viewport.yaml` inside the skill directory
  (Codex already uses `agents/openai.yaml` for client-specific fields; we follow that precedent). A key set in both
  places is a load error.
- `viewport-context export <dir> --portable` writes a copy with Viewport fields moved to the sidecar, ready to upload.
- `viewport-context lint --portable` flags frontmatter that a strict consumer would reject.

### 4.4 Validation

- JSON Schema `spec/schemas/context/skill/v1.json` (draft 2020-12), registered in core once stable.
- Conformance vectors `spec/conformance/{valid,invalid}/` cover both languages, including name edge cases (NFKC,
  Unicode letters per `skills-ref`), YAML 1.2 rules from core (`yes` is a string, duplicate keys are errors) and the
  Agent Skills lenient-loading cases. Strict by default; `strict=False` follows the agentskills.io client guide (warn
  on name mismatch, skip a skill with no description, collect warnings) for loading third-party folders.
- Limits, checked at load: name and description lengths per the spec, `SKILL.md` over 1 MiB is an error, directory
  scan depth 6 and 2,000 directories (the client guide's bounds), symlinks outside the source root are refused.

---

## 5. The `load_skill` tool

One tool, the same everywhere:

```json
{
  "name": "load_skill",
  "description": "Load a skill to get its instructions and tools. Available skills are listed in <available_skills>.",
  "input_schema": {
    "type": "object",
    "properties": { "name": { "type": "string", "enum": ["billing", "orders", "refunds", "..."] } },
    "required": ["name"],
    "additionalProperties": false
  }
}
```

- `enum` lists the loadable skills, sorted, so the model cannot ask for a skill that does not exist and the schema is
  byte-stable for the life of the registry.
- Above `catalog_limit` loadable skills (default 64) the enum would cost more than it saves, so the registry switches
  to search mode (3.4): `search_skills(query)` plus `load_skill` with a plain string name.
- The result is the `LoadResult` plus the instructions wrapped as the agentskills.io client guide recommends:
  `<skill_content name="refunds">...</skill_content>` followed by `<skill_resources>` (relative paths) when the skill
  has resources. Repeat loads return `already_loaded` with no body (dedup, saves tokens).
- Optional second tool `read_skill_resource(skill, path)`, enabled with `resources=True`: reads a file listed in a
  loaded skill's `resources`, confined to that skill's directory (no `..`, no absolute paths, no symlink escape),
  counted against the `resources` budget section, truncated with a marker past the cap.
- Names are configurable (`tool_name="activate_skill"`) for hosts that already use another convention. The catalog
  can live in the system prompt (default) or in the tool description (`catalog="tool"`, Claude Code's choice), which
  keeps the system prompt identical across registries.

Catalog format (default, deterministic, sorted by name; overridable with a `CatalogFormat` function):

```xml
<available_skills>
<skill name="billing">Explain invoices and change payment methods. Use for any billing question.</skill>
<skill name="refunds">Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.</skill>
</available_skills>
```

---

## 6. Prompt assembly, caching and budgets

### 6.1 Ordering rule

Every provider caches a byte prefix (Anthropic: explicit and automatic breakpoints, render order tools, system,
messages; OpenAI: automatic prefix caching from 1,024 tokens; Gemini: implicit caching from 2,048 or 4,096 tokens).
So Context orders everything by how often it changes:

| Tier | Contents | Changes when |
|---|---|---|
| `static` | Base instructions, `always` skills (by priority desc, then name), the catalog, ambient tools, `load_skill` | The registry or session config changes (deploys) |
| `session` | Skills loaded by router, trigger or code, **in load order** (append-only) | A skill loads |
| `turn` | The task, retrieved snippets, dates, ids, anything per request | Every request |

Skills the model loads arrive as `load_skill` tool results, inside the conversation, so they never touch the prefix
at all. That is the cache-friendliest place there is, and it is the default.

### 6.2 Determinism

- No clocks, ids or randomness in `static` or `session` content. Anything time-like must be passed in as a `turn`
  section. `lint` flags templates that reference `now`, `date` or `uuid`.
- Tool schemas serialize deterministically: keys sorted by code point, ECMAScript number printing (core
  `formatNumber`), no whitespace. Core's `canonicalJson` cannot be used as is because it rejects floats (receipt rules)
  and tool schemas contain them (`minimum: 0.5`); hashing uses `canonicalDigest` over the same stable form. Tool order
  is `load_skill`, then ambient tools by name, then bound tools in skill load order, each skill's tools in the order
  the skill lists them. Same state, same bytes, in both languages (conformance vectors compare the rendered
  requests byte for byte).
- Text normalization: LF line endings, trailing whitespace stripped, exactly one blank line between sections.
- Sessions pin each loaded skill to its content `hash`. If the registry hot-reloads mid-session, the session keeps
  the pinned content (a changed skill cannot silently rewrite a cached prefix) and `session.stale` lists what moved.

### 6.3 Cache breakpoints

`Prompt.breakpoints` names the last section of each stable tier. Renderers translate:

| Provider | What the renderer does |
|---|---|
| Anthropic | `cache_control: {type: "ephemeral"}` on the last `static` system block and the last `session` block (max 4 markers total, so we use at most 2 and leave 2 to the host). Optional `ttl: "1h"` on the static marker (`cache_ttl="1h"`); longer TTLs come first as the API requires. Never on a deferred tool (the API returns 400) |
| OpenAI | No markers needed (automatic). Sets `prompt_cache_key` to the static prefix hash when the host enables `cache_key=True`, so sessions sharing a prefix route together |
| Gemini | Implicit caching needs no markers. `context.gemini.cache(prompt)` creates an explicit `CachedContent` from the static tier for hosts that want it (explicit caching is not available on every Gemini model; the helper says so) |
| Generic | Exposes `breakpoints` and `prefix` hashes; does nothing else |

We report minimum cacheable sizes per provider and model from a table in the renderer (Anthropic 512 to 4,096
tokens depending on model; OpenAI 1,024; Gemini 2,048 or 4,096). `prompt.explain()` warns when the static tier is
below the target model's minimum, because then caching silently does nothing.

### 6.4 Budgets, priorities, truncation and eviction

`prompt()` fits content to the budget in a fixed order and records every decision in `prompt.dropped`:

1. Count every section with the session's `TokenCounter` (cached by content hash).
2. If a section exceeds its own cap: sections marked `truncate: true` (resources, retrieved snippets, the task) are cut
   at a paragraph boundary with a `[truncated N tokens]` marker. Skill instructions are never cut mid-text: a skill
   is in or out.
3. If the total exceeds `input_tokens`: drop optional sections by ascending priority, then by recency
   (oldest `session` load first). Catalog entries degrade before they disappear: descriptions shorten to the first
   sentence, then to name only, lowest priority first (the same idea Claude Code and Codex use for their skill lists).
4. One rule for what is kept: the base instructions, `always` skills and `required=[...]` skills are never dropped;
   `priority` orders everything else. Amendment (build, 2026-11-25): skill sections are never dropped at prompt time.
   A skill's instructions and its tool binding must agree, and dropping a `session`-tier skill per request would both
   break the cached prefix and leave its tools bound without their instructions. Skills enter and leave only through
   `load` (budget-checked, `reject` or `evict`) and `unload`, so at prompt time only `turn` sections (truncated, then
   dropped unless `truncate: false`) and catalog entries give way. If the kept set alone exceeds the budget, the prompt is returned with
   `budget.ok = false`. Python `prompt.raise_for_budget()` (the httpx idiom) and TS `prompt.throwIfOverBudget()` (the
   `AbortSignal.throwIfAborted()` idiom) raise `ContextBudgetExceeded` (code
   `context.budget_exceeded`) for hosts that want an exception.

On `load()`, the same budget applies before anything changes. Policy `on_over_budget`:
- `"reject"` (default): return `status: over_budget` with a message the model can act on ("Loading refunds needs 680
  tokens; 180 are free. Unload billing (300 tokens) first."). A load costs the skill's instructions plus the schemas
  of tools it newly binds (3.6 says what is counted).
- `"evict"`: unload the lowest-priority, least-recently-loaded `model`/`router`/`trigger` skills until it fits; report
  them in `evicted`. Tools of evicted skills unbind at once. Amended 2026-11-29: only `model` loads are evictable; a
  `router` or `trigger` load is policy and is never evicted. A skill the model loaded stays in the
  transcript (we cannot un-send it); eviction frees the tool schemas and the `session` tier, and the budget counts
  what Context will send next.

### 6.5 Tool exposure modes (the cache-versus-tokens choice)

Changing the tool list is the most expensive cache event on most providers (Anthropic: tools render first, so any
change invalidates everything; OpenAI: tools are part of the prefix and OpenAI recommends restricting rather than
removing). Context makes the trade explicit with `expose`:

| `expose` | Request shape | Tokens for unloaded tools | Cache on skill load | Where |
|---|---|---|---|---|
| `"bound"` (generic default) | Only bound tools, appended in load order | 0 | Invalidated from the tools block on each load (once per load, not per turn) | Every stack |
| `"deferred"` (Anthropic default) | Every bindable tool declared with `defer_loading: true`; on load, `load_skill`'s result carries `tool_reference` blocks for the skill's tools (GA tool-search mechanism) | 0 in context (deferred definitions are sent but not loaded into context) | Preserved | Anthropic Messages API and stacks that pass `defer_loading` through |
| `"allowed"` (OpenAI option) | Every bindable tool declared, stable order; `tool_choice: {type: "allowed_tools", mode: "auto", tools: [...]}` lists the bound ones | Full schemas, but cached | Preserved | OpenAI Responses and Chat Completions |

`deferred` is the best of both and the reason the Anthropic renderer is first class. The benchmark (section 12)
reports all three modes so users can pick with numbers.

`expose` is a registry default (`configure(expose=...)`) with `"auto"` as its default value: each renderer and adapter
resolves `"auto"` to its provider's best mode (Anthropic `deferred`, everything else `bound`). The session never needs
to know the provider: `LoadResult` stays neutral and the renderer emits `tool_reference` blocks, `allowed_tools` or a
plain list.

### 6.6 Token counting

```python
class TokenCounter(Protocol):
    name: str
    def count(self, text: str) -> int: ...
    def count_tool(self, tool: ToolSchema) -> int: ...    # default: count(canonical_json(schema)) + overhead
```

```ts
interface TokenCounter {
  readonly name: string;
  count(text: string): number;
  countTool?(tool: ToolSchema): number;
}
```

- Counting is synchronous on the hot path. Remote counters (Anthropic `messages.count_tokens`, OpenAI
  `responses.input_tokens.count`, Gemini `models.count_tokens`) are async and run at registry load, warming
  `SkillCache` by content hash; per-turn sections then use the estimator or a local tokenizer. This keeps
  `prompt()` pure and synchronous.
- **Default: `estimate`**, a deterministic estimator with no dependencies: tokens = ceil(sum over code points of a
  per-class weight), with weights for ASCII letters and digits, whitespace, punctuation, and CJK/other scripts, plus a
  fixed per-tool overhead. Identical in Python and TS (conformance vectors), microseconds per call, and calibrated
  conservatively (it should overcount by a small margin against the current Claude, OpenAI o200k and Gemini
  tokenizers on the benchmark corpus; the calibration script and its error table ship in `bench/`). Published error,
  not promised accuracy.
- Built in counters: `context.counters.tiktoken("o200k_base")` (Python `tiktoken`, TS `gpt-tokenizer`, both optional
  deps), `context.counters.anthropic(client, model)`, `context.counters.openai(client, model)`,
  `context.counters.gemini(client, model)` and `context.counters.gemini_local(model)` (google-genai
  `LocalTokenizer`, experimental upstream). We do not ship `@anthropic-ai/tokenizer`: its own README says it is not
  accurate for Claude 3 and later, and the repo is archived.
- Counts are approximate by nature: set `input_tokens` with headroom, and `prompt.explain()` prints the counter's name.

---

## 7. Events, tracing, logging

- **Ambient sink.** Every successful load emits a core Event to the ambient sink, so Viewport Evals
  sees it in trajectories with zero config:

  ```yaml
  type: skill_load
  skill: refunds
  tools: [lookup_order, issue_refund]
  tokens: 412
  via: model          # always | model | router | trigger | requires | manual
  status: loaded      # also over_budget, not_found, not_allowed (failed loads are events too)
  hash: sha256:9f2c...
  evicted: []
  ```

  Every API that emits also accepts `sink=` / `onEvent`. Two more events: `skill_unload`, and `context_assembly`
  (`{ tokens, budget, sections: [{id, tokens}], dropped, cache_prefix_hash }`, one per `prompt()`).
- **OTel** (API only, optional peer/extra, no-op when absent): span `viewport.context.assemble` with
  `viewport.context.tokens`, `viewport.context.budget.tokens`, `viewport.context.over_budget`,
  `viewport.context.skills` (loaded names), `viewport.context.dropped`, `viewport.context.prefix.static`; span
  `viewport.context.skill.load` with `viewport.context.skill`, `viewport.context.skill.via`,
  `viewport.context.skill.tokens`, `viewport.context.load.status`. Load spans parent under the active `execute_tool`
  span when the framework has one.
- **Logging**: silent by default, `viewportai.context` logger; never logs instructions or tool args at info.

---

## 7b. Configuration

Precedence: explicit arguments > environment > config file > defaults. No config is needed for the default path.

| Key | Default | `pyproject.toml` `[tool.viewport.context]` / `viewport.config.ts` `context: {}` | Env |
|---|---|---|---|
| `skills` | `["skills"]` | `skills = ["skills", "vendor/skills"]` | `VIEWPORT_CONTEXT_SKILLS` |
| `budget` | none (report only) | `budget = 8000` | `VIEWPORT_CONTEXT_BUDGET` |
| `counter` | `estimate` | `counter = "tiktoken:o200k_base"` | `VIEWPORT_CONTEXT_COUNTER` |
| `expose` | `auto` | `expose = "deferred"` | `VIEWPORT_CONTEXT_EXPOSE` |
| `catalog` | `system` | `catalog = "tool"` | |
| `catalog_limit` | `64` | `catalog_limit = 100` | |
| `on_over_budget` | `evict` | `on_over_budget = "reject"` | |
| `router` | none | `router = "keyword"` | |
| `discover` | `none` | `discover = "agents"` (scan `.agents/skills`, `.claude/skills`) | |

Counters and routers are registered by name so config can refer to them: built in `estimate`,
`tiktoken:<encoding>`, `anthropic:<model>`, `openai:<model>`, `gemini:<model>`, `gemini-local:<model>`; routers
`keyword`, plus user registrations (`@context.counter("mine")` in Python, `defineConfig({ context: { counters } })` in
TS). `load_skills()` with no arguments reads config.

---

## 8. Adapters

One adapter per integration slug. Each adapter does four things: expose `load_skill`, convert tools,
make bound tools visible per step, and keep `SessionState` where the framework keeps state. Every subpath exports one
function, `with_skills` (Python) / `withSkills` (TS), taking the shared registry (never a session) and returning the
framework's native composition unit, composed with anything the user already set (their `prepareStep`, their
`can_use_tool`), never overwriting it. The research finding that
shapes all of them: **almost every framework needs every tool declared up front and filtered per step.** So adapters
register all bindable tools (each wrapped in `session.guard`), and filter what the model sees.

Versions verified on 2026-11-25 from npm and PyPI package source. Adapters declare these as the minimum supported
peer/extra versions and CI tests against them and latest.

| Slug | Verified version | Mechanism (exact API) | Where state lives | Cache on load | Caveats |
|---|---|---|---|---|---|
| `ai-sdk` | `ai` 7.0.181 (v6 6.0.336 also supported) | `withSkills(skills, { prepareStep?, session? })` returns `{ tools, activeTools, prepareStep }` to spread. `tools` holds `load_skill` and every bindable tool (guarded). Our `prepareStep` rebuilds the session from `messages` (the transcript is the state), returns `{ activeTools, instructions }` on every step (`activeTools` does not persist between steps; `instructions` replaces deprecated `system`), then calls the user's own `prepareStep` and merges: `activeTools` by intersection, other fields user-wins | The transcript; router and code loads in `runtimeContext` | Invalidated (the provider tool list changes). With `@ai-sdk/anthropic`, `expose: "deferred"` maps to Anthropic `deferLoading` provider options (tested) | A call to an inactive tool fails as `NoSuchToolError` in the SDK; our guard covers frameworks that do not check. Works with `ToolLoopAgent` |
| `langgraph` (Python and JS) | `langchain` 1.5.2 / `langgraph` 1.2.24 (py); `langchain` 1.6.8 / `@langchain/langgraph` 1.7.5 (js) | `with_skills(skills)` returns an `AgentMiddleware` (py) / a `createMiddleware({...})` value (js) with `state_schema` adding a `skills` key, `tools = [load_skill, *bindable]` (registered so `ToolNode` can execute them) and `wrap_model_call` / `wrapModelCall` calling `handler(request.override(tools=visible))` (js: `handler({ ...request, tools })`). `load_skill` returns `Command(update={"skills": state, "messages": [ToolMessage(...)]})` | Graph state key `skills`, persisted by checkpointers per `thread_id`. The session is rebuilt from state each call | Invalidated (tool list changes) unless the model is Anthropic and `expose: "deferred"` passes through `langchain-anthropic` (not in 0.1) | Custom graphs use `session.tools` with their own `ToolNode` and the exported `skills_reducer` |
| `claude-agent-sdk` | `claude-agent-sdk` 0.2.189 (py), `@anthropic-ai/claude-agent-sdk` 0.3.332 (ts) | `with_skills(skills)` returns options to merge into `ClaudeAgentOptions` / `query({ options })`: one in-process MCP server per skill (`create_sdk_mcp_server` / `createSdkMcpServer`), started disabled, plus a `load_skill` server; on load the adapter calls `toggle_mcp_server(name, True)` / `toggleMcpServer(name, true)` on the live client. `can_use_tool` / `canUseTool` (or a `PreToolUse` hook) denies unbound calls (guard), composed with the user's callback | A `Session` held next to the `ClaudeSDKClient` / `Query` | Handled by Claude Code (tool search defers MCP tools by default) | No supported way to add one tool to a running server (Python's bridge drops `list_changed`), hence one server per skill. Native `SKILL.md` skills also work in this SDK; our adapter adds binding, budgets and events, and `viewport-context export --claude` writes a registry to `.claude/skills` |
| `openai-agents` | `openai-agents` 0.26.0 (py), `@openai/agents` 0.22.0 (ts) | `with_skills(skills, agent)` returns `agent.clone(tools=[load_skill, *bindable], instructions=...)`. Each bindable `FunctionTool` gets `is_enabled=lambda ctx, agent: name in session_of(ctx)` (ts `isEnabled`) and `instructions` becomes a callable that adds `session`-tier skills; the runner re-evaluates both every turn. The clone is shared; the per-conversation `Session` comes from the run context | `context=skills.session()` (the run context is the session), or `state_from=lambda ctx: ctx.context.skills` for hosts with their own context type | Invalidated (disabled tools are omitted from the request) | Never mutates the caller's agent |
| `pydantic-ai` | `pydantic-ai` 2.74.0 | `with_skills(skills)` returns a `SkillsToolset` (an `AbstractToolset`) that yields `load_skill` plus bound tools each step and contributes instructions via `get_instructions(ctx)`. The session is rebuilt from `ctx.messages` each step | The message history (Pydantic AI already persists it across runs), or `state_from=lambda ctx: ctx.deps.skills` | Invalidated (tool list changes) | Pydantic AI 2.x has native `Capability(defer_loading=True)` + `load_capability`, the closest prior art. `skills.to_capabilities()` exports a registry to that mechanism for users who prefer it (no Viewport budgets or guard on that path) |
| `mastra` (planned, not in 0.1) | `@mastra/core` 1.86.0 | `withSkills(skills, { prepareStep? })` returns `{ tools, prepareStep }` for `agent.stream`/`generate`: all tools declared, `prepareStep` returns `activeTools` and `systemMessages`, composed with the user's as in `ai-sdk` | The transcript, or `requestContext` | Invalidated | Mastra can also replace `tools` in `prepareStep`; we filter with `activeTools` for parity with AI SDK until that path is tested |
| `anthropic` | `@anthropic-ai/sdk` / `anthropic` 2.14.0 | `prompt.render("anthropic")` returns `{ system, tools, messages_suffix }` with cache markers. `expose: "deferred"` (default here): every bindable tool declared with `defer_loading: true`, `load_skill`'s `tool_result` content carries `tool_reference` blocks for the skill's tools (custom tool search, GA), instructions in the same result. After an unload or eviction the guard refuses the tool (beta `tool_removal` messages are an open question, section 18) | The host's loop owns `Session` | Preserved | `defer_loading` + `cache_control` on the same tool is a 400 (renderer never does it). At least one tool must be non-deferred (`load_skill` always is). A `tool_result` carries text and `tool_reference` blocks together |
| `openai` | `openai` 3.59.0 | `prompt.render("openai")` for Responses (and Chat Completions). `expose: "bound"` default; `expose: "allowed"` keeps `tools` identical every request and sets `tool_choice: { type: "allowed_tools", mode: "auto", tools: [{ type: "function", name }] }` | Host loop | `allowed`: preserved; `bound`: invalidated | `allowed` keeps unloaded schemas in the (cached) prompt: the benchmark shows the trade |
| `otel` | `@opentelemetry/api` 1.x | Spans in section 7 | n/a | n/a | No SDK installed by us |

Gemini has no adapter in 0.1; the generic renderer covers `google-genai` 3.6.1 (`tools`, `system_instruction`,
explicit cache helper in section 6.3).

Every adapter has the same three tests: tools appear only after `load_skill`; an unbound call is refused by the guard;
the `skill_load` event lands in a `trace()` scope. Each runs against the real framework with its scripted model fake.

---

## 9. Stores and caches

| Interface | Default | Built in | Purpose |
|---|---|---|---|
| `SkillSource` | `from_dir("skills")` | dir (globs, multiple roots, precedence), inline, Python package resources / npm package dir | Where skills come from. Remote (HTTP, git, provider Skills APIs) is post-0.1 |
| `SkillCache` | in-memory LRU | file cache `.viewport/context/` keyed by content hash and counter name | Parsed skills and token counts, so cold starts with remote counters are cheap |
| `SessionStore` | none (state is a value you keep) | memory, SQLite (`.viewport/context.sqlite`) | For hosts without their own state, keyed by session id, compare-and-set on a version number |

`watch=True` (dev only) reloads the registry when files change; live sessions keep their pinned content (6.2).

---

## 10. Concurrency and scale

- `SkillRegistry` is immutable and safe to share across threads, tasks and requests. Build it once at startup.
- `Session` is cheap (a list of names and hashes) and owned by one conversation. State changes (`load`, `unload`)
  are synchronous, in memory and atomic (a `threading.Lock` in Python; JS is single threaded), so they need no async
  coordination. `call` is async because tools do IO; the state change inside a `load_skill` call happens before the
  first await. Parallel tool calls that load two skills in one model turn apply in the order of the tool calls in the
  model message (adapters pass that order through), so the resulting state is deterministic.
- Adapters never share a `Session` between conversations: they take the registry and rebuild the session per run
  from the transcript or framework state (3.3).
- `prompt()` is pure and synchronous; nothing in the hot path does IO. Token counts are memoized by content hash.
- Persisted state uses a `v` field and a registry hash; resuming against a different registry re-validates and
  reports skills that no longer exist as `not_found` instead of failing the turn.
- Scale target for 0.1, measured in `bench/`: registry of 1,000 skills loads in under 500 ms from disk with the
  estimator; `prompt()` under 1 ms p50 for 50 loaded skills.

---

## 11. Testing helpers and CLI

`viewportai.context.testing` / `@viewportai/context/testing`. Fakes are public API.

```python
from viewportai.context.testing import script, load, call, say, word_counter

async def test_refund_flow(tmp_skills):           # pytest-asyncio auto mode                       # pytest fixture: writes real SKILL.md files to a temp dir
    skills = tmp_skills({"refunds": {"description": "Refund orders.", "tools": ["issue_refund"], "body": "Be careful."}},
                        tools=[issue_refund], counter=word_counter())
    session = skills.session()

    run = await script(load("refunds"), call("issue_refund", order_id="A-1001"), say("Done")).run(session)

    assert session.loaded == ["refunds"]                 # LoadedSkill compares equal to its name
    assert "refunds" in session
    assert (await session.call("search_docs", query="x")).refused
    assert run.cache_invalidations <= 1                  # prefix breaks across the scripted turns
    assert session.prompt("hi").shares_prefix_with(session.prompt("bye"))
```

```ts
import { script, load, call, say, skillsDir, wordCounter, contextMatchers, promptSerializer } from "@viewportai/context/testing";
expect.extend(contextMatchers);
expect.addSnapshotSerializer(promptSerializer);

const skills = await loadSkills(await skillsDir({ refunds: { description: "Refund orders.", tools: ["issue_refund"] } }),
  { tools: [issueRefund], counter: wordCounter() });
const run = await script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done")).run(skills.session());

expect(run.session).toHaveLoaded("refunds", { tokens: 2, tools: ["issue_refund"] });
expect(run).toInvalidateCacheAtMost(1);
expect(run.session.prompt()).toBeWithinBudget();
expect(run.session.prompt()).toMatchSnapshot();          // native snapshot, readable serializer
```

- **Scripted model fake** (`script(...)`): a list of model turns (`load`, `call`, `say`) replayed through
  `session.call`, with no framework and no key. The same script also produces a framework model fake per stack:
  `script.ai_sdk_model()` (an AI SDK `MockLanguageModel`), `script.pydantic_ai_model()` (a `FunctionModel`),
  `script.langchain_model()` (a fake chat model emitting the tool calls). Adapter tests and examples use these, so
  "tools appear as skills load" is shown end to end against the real framework with no API key.
- **Real folders in tests**: `tmp_skills` (pytest fixture) and `skillsDir({...})` (TS) write real `SKILL.md` files to a
  temp dir, so tests exercise the real parser. `fake_skills({...})` / `fakeSkills({...})` builds an inline registry
  when the parser is not the point.
- **Deterministic counters**: `word_counter()` (one token per whitespace-separated word) and `fixed_counter(n)`.
- **Plain asserts in Python**: values compare naturally (`session.loaded == [...]`, `"x" in session`,
  `result.refused`); `prompt.explain()` is the `repr`, so pytest failure output and syrupy snapshots are readable.
- **Cache stability as a test**: `run.cache_invalidations` / `toInvalidateCacheAtMost(n)` counts prefix breaks across
  a scripted run, per renderer (`run.cache_invalidations_for("anthropic")`).
- Pytest plugin (`pytest11`): fixtures `skills` (loads the project's `skills/` with config), `tmp_skills`, and
  `skill_events` (captures `skill_load` events). Never a fixture named `context`.

CLI `viewport-context` (Python and Node ship the same commands):
- `lint [dir] [--portable]`: validate, budget checks, determinism checks.
- `inspect [dir] [--counter tiktoken:o200k_base]`: catalog and per-skill token table.
- `prompt [dir] --load refunds --input "..." [--render anthropic]`: print the exact request a session would send.
- `export [dir] --portable --out dist/skills`: Agent Skills-clean copies (4.3).
- `bench`: run the benchmark (section 12).

---

## 12. Benchmark

Goal: measure how much context per-skill binding saves against binding every tool up front, and what it does to
cache behavior. Every number we publish comes from `bench/run.{py,ts}` in this repo, with its inputs committed, and
the output file names the date, tokenizer and model.

**Corpus (committed, public, clean room):**
- Tool schemas taken verbatim from public MCP reference servers and public OSS tool libraries under permissive
  licenses (filesystem, git, fetch, memory, time, plus public SaaS-style servers), with attribution and pinned
  commits. We record the license for each.
- Skills written by us for the benchmark: 20 to 40 skills grouping those tools by job (e.g. "git-history",
  "issue-triage"), each with honest instructions of realistic length.
- 50 scripted tasks, each with the set of skills a competent agent needs (ground truth written before measuring).

**Arms:**
1. `all-upfront`: every tool schema plus every skill's instructions in the system prompt.
2. `all-tools-catalog`: every tool schema, skills as catalog + `load_skill` (disclosure without binding).
3. `bound`: catalog + `load_skill`, tools bound on load (`expose="bound"`).
4. `deferred`: as 3 with `expose="deferred"` (Anthropic).
5. `allowed`: as 3 with `expose="allowed"` (OpenAI).

**Metrics per task and aggregate (median, p90):**
- Context tokens per model call and summed over the scripted trajectory, counted three ways: the estimator,
  `tiktoken` o200k (offline, always run), and the Anthropic `count_tokens` endpoint when `ANTHROPIC_API_KEY` is set
  (free endpoint; results committed with model and date).
- Reduction ratio of each arm against `all-upfront`.
- Cache events: number of prefix invalidations per trajectory (computed from the rendered requests with a prefix
  diff), and the cache-read fraction a provider would see (computed; optionally measured with a live run).
- Estimator error against each real tokenizer (feeds the calibration table in 6.6).

**Live arm** (planned; needs a model API key, results committed with their cost): replay the 50 tasks with a real model in
arms 1, 3 and 4, recording `usage` (`input_tokens`, cache reads/writes) and task success graded by Viewport Evals
cases. This answers "does it hurt quality", which token counts cannot. Until it runs, no reduction number is quoted
outside `bench/RESULTS.md`.

**Reporting rules:** `make bench` writes to the untracked `bench/out/`; `make bench-update` refreshes the committed
`bench/results/<date>-<counter>.json` and the generated `bench/RESULTS.md`. The README quotes only numbers from that
file, with the corpus size next to them. Its summary names the counter, the `all-upfront` baseline, that the count is
offline, and the comparable approaches it does not measure (Anthropic tool search with `defer_loading`). The reduction
depends on how many tools and skills a project has, so the curve (reduction versus catalog size, 5 to 36 skills) is
published next to it.

---

## 13. Module map

```
context/
  spec/schemas/context/skill/v1.json  session-state/v1.json  load-result/v1.json
  spec/conformance/                   # skill parsing, estimator counts, assembly bytes, load decisions
  ts/src/
    index.ts            # loadSkills, SkillRegistry, defineSkill, Session, ContextBudget, types
    skill.ts            # parse + validate SKILL.md (frontmatter via core YAML loader), hashing
    source.ts           # fromDir, inline, package sources
    registry.ts         # SkillRegistry, tool resolution, requires graph
    session.ts          # Session, SessionState, load/unload, policies
    prompt.ts           # sections, tiers, ordering, budget fitting, Prompt
    catalog.ts          # catalog formats
    tools.ts            # load_skill / read_skill_resource tools, guard middleware
    tokens/             # estimate.ts, tiktoken.ts, anthropic.ts, openai.ts, gemini.ts
    routers/            # keyword (BM25), embedding, model
    render/             # anthropic.ts, openai.ts, gemini.ts, generic.ts
    events.ts           # skill_load et al. to the ambient sink; otel.ts
    ai-sdk/  langgraph/  claude-agent-sdk/  openai-agents/  mastra/  anthropic/  openai/
    testing/            # fakeSkills, counters, vitest matchers
    cli.ts
  python/src/viewportai/context/
    __init__.py  skill.py  source.py  registry.py  session.py  prompt.py  catalog.py  tools.py
    tokens/  routers/  render/  events.py  otel.py
    langgraph.py  claude_agent_sdk.py  openai_agents.py  pydantic_ai.py  anthropic.py  openai.py
    testing.py  pytest_plugin.py  cli.py
  examples/{ts,python}/{quickstart, ai-sdk, langgraph, openai-agents, pydantic-ai, anthropic-loop}/
  bench/  corpus/  run.py  run.ts  RESULTS.md
  docs/
```

Dependencies: TS `@viewportai/core` only (adapters' frameworks as optional peers, `gpt-tokenizer` optional);
Python `viewport-core`, `pydantic>=2.7`, extras `[langgraph] [claude-agent-sdk] [openai-agents] [pydantic-ai]
[anthropic] [openai] [gemini] [tiktoken] [otel]`. No regex in skill parsing beyond core's RE2.

---

## 14. Parity table

| Concept | Python | TypeScript |
|---|---|---|
| Load a folder | `context.load_skills("skills/", tools=[...], budget=8_000)` | `await loadSkills("skills", { tools, budget: 8_000 })` |
| Inline skill | `context.Skill(name=..., ...)` | `defineSkill({ name, ... })` |
| Registry | `SkillRegistry`, `skills.configure(...)` | `SkillRegistry`, `skills.configure({...})` |
| Session | `skills.session()`, `skills.session(messages=...)` | `skills.session()`, `skills.session({ messages })` |
| Dispatch | `await session.call("load_skill", name="refunds")` | `await session.call("load_skill", { name: "refunds" })` |
| Code load | `session.load("refunds")` (raises `SkillNotFound`) | `session.load("refunds")` (throws `SkillNotFound`) |
| Build a request | `session.prompt(input, messages=..., extra=...)` -> `Prompt` | `session.prompt(input, { messages, extra })` -> `Prompt` |
| Tool names | `prompt.tool_names` | `prompt.toolNames` |
| Budget | `ContextBudget(input_tokens=..., sections=...)` or `budget=8_000` | `{ input_tokens, sections }` or `budget: 8_000` |
| Budget failure | `prompt.raise_for_budget()` | `prompt.throwIfOverBudget()` |
| Render | `prompt.render("anthropic")` | `prompt.render("anthropic")` |
| Prefix check | `prompt.shares_prefix_with(other)` | `prompt.sharesPrefixWith(other)` |
| Guard middleware | `session.guard` | `session.guard` |
| Adapter | `from viewportai.context.<slug> import with_skills` | `import { withSkills } from "@viewportai/context/<slug>"` |
| Counter | `context.counters.estimate()` | `counters.estimate()` |
| Router | `context.keyword_router(top_k=2)` | `keywordRouter({ topK: 2 })` |
| Test helpers | `viewportai.context.testing` | `@viewportai/context/testing` |
| Error base | `ContextError(ViewportError)` | `ContextError extends ViewportError` |
| Errors | `SkillNotFound`, `ContextBudgetExceeded`, `SpecError` | same names |
| Event | `skill_load` | `skill_load` |

Sync/async: TS `loadSkills` is async (file IO). Python `load_skills` is sync (local file reads at startup, where
users need a sync form) with `aload_skills` for remote sources and remote counters (recorded as a deviation from
"async first", section 16). `session.load` and `prompt` are synchronous in both; `call` is async in both.

---

## 15. Out of scope for 0.1

- Executing skill scripts. We list them; running untrusted code is the host's (or a sandbox's) job.
- Remote skill sources and syncing with provider Skills APIs (`/v1/skills` at Anthropic and OpenAI). Planned 0.2.
- MCP servers as skill-bound tool providers. Planned 0.2 (a skill naming an MCP server; Anthropic `mcp_toolset` with
  `defer_loading`). Until then, convert MCP tools to core `Tool`s and bind them by name.
- Conversation compaction and summarization. Context budgets what it produces; it does not rewrite history.
- Retrieval (RAG) and memory. A retrieved snippet is just a `turn` section you pass in.
- A hosted service, UI or skill marketplace.

---

## 16. Choices that differ from the shared Viewport conventions

1. **New event types** `skill_unload` and `context_assembly` alongside `skill_load`, and four optional fields on
   `skill_load`: `via`, `status`, `hash`, `evicted`. Additive; readers ignore unknown events. Core's trajectory schema
   carries them.
2. **`ContextBudget` shape**: built on core `Budget.input_tokens` (input tokens of one request) plus per-section caps.
   No new budget key in core.
3. **Skill format portability**: Viewport skills are a strict superset of the Agent Skills frontmatter, but strict
   consumers (claude.ai and Skills API uploads, `skills-ref`) reject extra keys, so the Viewport fields may also live
   in an `agents/viewport.yaml` sidecar, and an exporter writes spec-clean copies.
4. **Python sync-first loading**: Viewport IO APIs are async first, but `load_skills` is sync (startup file reads) with
   `aload_skills` for remote sources; every per-turn API is either pure (`prompt`, `load`) or async (`call`).
5. **Claude Code field honored**: `disable-model-invocation: true` maps to `loading: manual` for cross-client folders.
6. **Default skill locations**: `skills/*/SKILL.md` by default, plus opt-in `discover="agents"` that scans the
   cross-client locations (`.agents/skills`, `.claude/skills`) per the agentskills.io client guide, project before
   user.

---

## 17. What Context needs from core

What Context uses from core (all present in core's API):

- `Tool`, `defineTool` / `@tool`, `ToolContext`, `ToolMiddleware`, `wrapTool` / `wrap_tool`, `compose`. The guard is
  a `toolMiddleware`, applied with `wrapTool` so a refused call is still recorded as a `tool_call` with an error.
- `SkillLoadEvent` (core already has it), `emit`, `span`, `withSink` / `with_sink`, `trace`; `TrajectoryRecorder`.
- Core's trajectory schema for `skill_load` (with `via`, `status`, `hash`, `evicted`), `skill_unload` and
  `context_assembly`.
- `ViewportError` / `SpecError` with file/line/column issues; Context subclasses them.
- `loadYaml` / `load_yaml` with `locate(path)` for frontmatter errors; `canonicalDigest`; `formatNumber`.
- `stableJson` for tool schemas (sorted keys, `formatNumber`, floats allowed; `canonicalJson` rejects floats by
  design).
- `compileMatcher` (for `triggers`, compiled once per registry), `budget` schema and `checkBudget`, RE2.
- `Clock` not needed (prompt building is clock-free by design); `SequentialIds` not needed.
- Testing: trajectory builder, so Context's tests can assert on emitted events.

Provider hints (`defer_loading`, `strict`) travel in an open `provider_options` / `providerOptions` bag on the tool.

---

## 18. Open questions

1. Skill extension fields: frontmatter by default with a sidecar alternative (as built), or sidecar only (maximum
   portability, less pleasant to author)? Revisit after real users.
2. `catalog_limit` default (64) for switching from the enum to `search_skills`: keep, or tune after the live benchmark
   arm?
3. Anthropic's mid-conversation `tool_addition` / `tool_removal` messages (beta) could replace `tool_reference` blocks
   under `deferred`; not implemented in 0.1.

---

## 19. Durable execution and multi-tenancy

Context holds no durable state of its own: `SessionState` is a value the host keeps (graph state, run context, its
own store) and the transcript is the rest of the state. So there is no crash-recovery suite for Context; what follows
is its at-least-once contract.

| Operation | Runs twice (retry, replay, recovery) | Idempotency key |
|---|---|---|
| `registry.session(state=, messages=)` | Same inputs, same session: rebuilding is pure | The inputs themselves |
| `session.prompt(...)` | Pure: same registry, state and arguments give the same bytes | n/a |
| `load_skill` through `session.call` | Second load returns `already_loaded` with no body and no state change; it does no I/O | Skill name |
| Replay of a transcript (`sync`, `session(messages=)`) | Calls already seen are skipped | Tool call id (`call_id` / `callId`) |
| `session.load` / `unload` from code | Idempotent (`already_loaded`; `unload` of an absent skill returns false) | Skill name |
| A bound tool through `session.call` | Context runs it once per call; the tool's own effect is the host's to make idempotent (wrap it in a durable step) | Host-defined |
| Events (`skill_load`, `skill_unload`, `context_assembly`) | Emitted again on a live re-run; never on transcript replay | Core event ids (seed hook in core) |

Hosts on a durable runtime put the model call in a durable step and keep Context's work outside or inside it freely:
assembly and `load_skill` are pure functions of state (examples `langgraph-durable`, which runs the Python model step
under DBOS).

**Multi-tenancy.** One registry per tenant: `configure(...)` for different defaults (shares everything), `extend(...)`
for tenant skills and tools on a shared pack (layered: shares the pack's skills, tools and owner lists by reference;
measured in `bench/TENANTS.md`). Process-wide caches are keyed on immutable values (a tool object and a counter, a
skill's content hash, a registry object), never on tenant identity or mutable state, so nothing leaks between tenants.
Sessions are per conversation and never shared. Planned, once core carries it: an optional `tenant` on sessions,
included in every event Context emits.

**Planned, both additive.** Reasons on refusals (`deny={skill: reason}` surfaced in `LoadResult.message` and events),
and `Section.source` provenance in `context_assembly` events.

## Appendix A: research notes (2026-11-25)

All checked on 2026-11-25 against official docs or package source. Doc pages showed no "last updated" dates.

### A.1 Skills formats

| Source | Facts used in this design | Link |
|---|---|---|
| Agent Skills spec | Fields `name` (1-64, `[a-z0-9-]`, matches dir), `description` (1-1024), `license`, `compatibility` (1-500), `metadata` (string map), `allowed-tools` (experimental). Levels: metadata ~100 tokens, body under 5,000 tokens and 500 lines, resources on demand | https://agentskills.io/specification |
| Agent Skills client guide | Scan `.agents/skills`, `.<client>/skills`, user dirs; project overrides user; depth 4-6, max 2,000 dirs; `activate_skill` with enum; `<skill_content>` and `<skill_resources>` wrapping; dedupe activations; lenient loading rules | https://agentskills.io/client-implementation/adding-skills-support |
| `skills-ref` | Rejects keys outside the six fields; NFKC names; "demonstration only", no releases | https://github.com/agentskills/agentskills/tree/main/skills-ref |
| Claude Code | Ignores unknown keys; own fields (`when_to_use`, `disable-model-invocation`, `context: fork`, ...); skill list 1% of window, 1,536 chars per entry | https://code.claude.com/docs/en/skills |
| Claude Agent SDK | Filesystem skills only, `skills` option (`"all"` or names), `setting_sources` | https://code.claude.com/docs/en/agent-sdk/skills |
| Claude API Skills | `/v1/skills`, `container.skills` (max 20), uploads accept only the six spec keys | https://platform.claude.com/docs/en/build-with-claude/skills-guide |
| Codex | `.agents/skills` up to repo root, `~/.agents/skills`; `agents/openai.yaml` sidecar; catalog 2% of context | https://learn.chatgpt.com/docs/build-skills |
| OpenAI API skills | Shell tool environments with `skill_reference` or inline zip; `/v1/skills` follows agentskills.io validation | https://developers.openai.com/api/docs/guides/tools-skills |
| Other adopters | Gemini CLI, VS Code / Copilot, Cursor, Goose, Letta, Microsoft Agent Framework (`load_skill`, `read_skill_resource`) | linked from the agentskills.io docs and each vendor's docs |

### A.2 Caching

| Provider | Rules this design relies on | Link |
|---|---|---|
| Anthropic | Prefix order tools, system, messages; max 4 breakpoints; TTL 5m (default) or 1h, longer first; minimum 512 to 4,096 tokens by model; 20-block lookback; top-level automatic caching; tool definition changes invalidate everything; `tool_choice` changes invalidate messages only | https://platform.claude.com/docs/en/build-with-claude/prompt-caching |
| Anthropic tool search | `defer_loading: true` keeps definitions out of context; `tool_reference` blocks (also from a custom tool's result) surface them without breaking the cache; max 10,000 deferred tools; a deferred tool with `cache_control` is a 400; at least one non-deferred tool | https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-search-tool |
| Anthropic tool changes | `tool_addition` / `tool_removal` in a mid-conversation system message, beta `mid-conversation-tool-changes-2026-07-01` (by reference) or `inline-tools-2026-09-15` (by value); not on Sonnet 5 or Foundry | https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/change-tools-or-instructions |
| OpenAI | Automatic prefix caching from 1,024 tokens; tools and `text.format` are in the prefix; keep tools stable and restrict with `allowed_tools`; `prompt_cache_key`; GPT-5.6+ explicit breakpoints and `prompt_cache_options.ttl` (`30m`, `12h`); older models `prompt_cache_retention` (`in_memory`, `24h`) | https://developers.openai.com/api/docs/guides/prompt-caching |
| Gemini | Implicit caching on 2.5+ (2,048 or 4,096 minimum by model); explicit `client.caches.create` with `system_instruction`, `tools`, `ttl` (default 1h), not on Gemini 4 | https://aistudio.google.com/docs/caching?generate-content=true |

### A.3 Token counting

| Option | Facts | Link |
|---|---|---|
| Anthropic `messages.count_tokens` | Free, separate rate limits (5k to 20k RPM by tier); estimate; newer tokenizer (Opus 4.7+) yields about 30% more tokens | https://platform.claude.com/docs/en/build-with-claude/token-counting |
| OpenAI `responses.input_tokens.count` | Same payload as `responses.create`, includes tool and format overhead | https://developers.openai.com/api/docs/guides/token-counting |
| tiktoken | `o200k_base` for gpt-5*, gpt-4.1, gpt-4o, o-series; PyPI `tiktoken` 0.14.0 | https://github.com/openai/tiktoken |
| Gemini | `models.count_tokens`; `google.genai.local_tokenizer.LocalTokenizer` (experimental, no Gemini 4); `google-genai` 3.6.1 | https://aistudio.google.com/docs/tokens?generate-content=true |
| JS tokenizers | `gpt-tokenizer` 4.1.2 (all OpenAI encodings, `countTokens`); `js-tiktoken` 1.0.21; `@anthropic-ai/tokenizer` 0.0.4 (archived, inaccurate for Claude 3+) | npm |

### A.4 Dynamic tools per framework

See the section 8 table (mechanisms, exact API names, versions). Sources: LangChain middleware
(https://docs.langchain.com/oss/python/langchain/middleware), Claude Agent SDK custom tools
(https://code.claude.com/docs/en/agent-sdk/custom-tools), OpenAI Agents SDK
(https://openai.github.io/openai-agents-python/tools/, https://openai.github.io/openai-agents-js/), Vercel AI SDK loop
control and tool search (https://ai-sdk.dev/docs/agents/loop-control, https://ai-sdk.dev/docs/ai-sdk-core/tool-search),
Pydantic AI capabilities and toolsets (https://pydantic.dev/docs/ai/capabilities/overview/,
https://pydantic.dev/docs/ai/toolsets/), Mastra (https://mastra.ai/reference/agents/agent), OpenAI function calling
`allowed_tools` (https://developers.openai.com/api/docs/guides/function-calling). Each mechanism was read from the
installed package source, not only docs.

### A.5 Prior art

LangChain deepagents skills (Python, `metadata.include_tools` binding, no budgets), langgraph-bigtool (embedding tool
retrieval, no skills), LlamaIndex `ObjectIndex` tool retrieval (re-binds per turn), Semantic Kernel plugin filters
(static), Mastra Workspace skills (TS, BM25 skill search, no tool binding), Microsoft Agent Framework `SkillsProvider`,
Spring AI `SkillsTool` (Java), and several early single-language PyPI loaders (`skillkit`, `pydantic-ai-skills`, ...).
None combines catalog budgets, cache-stable ordering, skill-scoped tool binding and a shared Python + TS spec.

---

## Decision log

Dated records of what changed while building v0.1 and why. Each one is covered by tests in both languages, and by
conformance vectors where the behavior is observable across them.

### 2026-11-25: exact budgets and coherent binding

- A model load returns one `<skill_content name="x">` block per skill with `<skill_resources>` nested inside it; the
  budget counts exactly that block. `LoadResult.tokens` is new content plus newly visible tool schemas.
- Load-time budget floor: base instructions, static skills, the catalog at name-only level, loaded content and
  counted tools must fit `input_tokens` (the catalog can degrade at prompt time, so it is counted at its floor).
- `allow` and `loading: manual` apply across the whole `requires` closure: a skill is loadable by the model only if
  every skill it requires is too (or already static). `allow` binds every other path the same way (2026-11-28).
- Skills are never dropped at prompt time: a skill's instructions and its tool binding must agree, so skills enter and
  leave only through `load` and `unload`; only turn extras and catalog entries give way to the budget.
- `Prompt.stableToolNames` (tools declared up front for the current expose mode) and `ExtraSection.priority`
  (default 50, orders truncation and dropping of turn extras).
- Skill names stay ASCII (`[a-z0-9-]`, the schema rule); the NFKC note in 4.4 is not adopted in 0.1.

### 2026-11-25: adapters, as the SDKs actually allow

Read from the installed SDKs' type definitions and source, and tested against the real packages:
- OpenAI Agents: `withSkills(skills, agent, { sessionFrom? })` / `with_skills(skills, agent, session_from=)`. The
  option returns a live `Session`, because the run context holds it across turns. Bindable tools are declared in
  skill-listing order (the runner sends enabled tools in declaration order). Routers and input triggers need
  `await session.prepare(input)` before the run; the SDK has no per-run input hook.
- Claude Agent SDK: one object per conversation, `{ session, options, servers, attach, refresh, settled }`. load_skill
  lives on an always-loaded `skills` server and each skill's tools on `skill-<name>`; `attach` disables unloaded skill
  servers and load_skill enables them (`toggleMcpServer`). Enforcement is a `PreToolUse` hook (not `canUseTool`, which
  would change permission behavior for every other tool) plus the session guard in every handler. In TypeScript the
  hook judges only tools of in-process servers this host registered (`mcp_server.source === "sdk"`); the Python SDK's
  hook input carries no provenance, so it matches the exact `mcp__<server>__` prefix (a configured server reusing one
  of those names can only be denied by it, never allowed).
- Anthropic and OpenAI host loops: `withSkills(skills, renderOptions)` returns `{ request, toolResults, session }`.
  Pending calls run in order on a session rebuilt from the messages before them. TypeScript remembers router and
  trigger loads per conversation array; Python lists cannot be weakly referenced, so Python hosts pass `state=`.
- Pydantic AI: a `SkillsToolset` on `AbstractToolset` (`DynamicToolset` re-enters its inner toolset whenever the
  factory returns a new object).
- `session.call(name, args, { attributes })` passes a framework's call details through to tools converted with an
  adapter's `coreTools`. Python's `session.call(tool, /, **args)` takes the name positionally so a tool argument called
  `name` works; `session.dispatch(...)` is the full form.
- Under `expose: "allowed"` the OpenAI tools array is ordered independently of load order (stable tools, then all
  others by name), so a load never changes the declared array.
- Built-in tools use core's `validate: false`: a model's bad arguments (an unknown skill name) are a readable result,
  not a schema error.
- Deferred past 0.1: a Mastra adapter (it needs session identification inside tool execution and a parser for its
  message format) and a Gemini adapter (`renderGemini` covers request rendering).

### 2026-11-25: hardening after a security and correctness review

- **Next step, not the same step.** Tools bound by a model `load_skill` become callable on the model's next step. A call
  in the same step (parallel calls in one message) is refused with a readable message, because a tool must not run
  before the model has read the skill's instructions, and adapters had disagreed. A step starts when a prompt is built;
  `nextStep()` / `next_step()` starts one by hand. Code loads apply at once.
- **Strict replay.** Sessions rebuilt from messages honor only tool calls in model-written messages, count a
  `load_skill` only when its result is in the transcript, and replay input triggers over user messages in order, so
  trigger loads survive a rebuild.
- **Restored state is checked.** Entries inconsistent with their `via` (a model load of a `manual` or disallowed
  skill, a trigger load of a non-trigger skill) are refused and listed in `session.rejected`; `requires` entries are
  re-derived. `manual` entries are the host's own and are kept, so client-writable state must never reach `state=`.
- **LangGraph state key is private** (`_skills`): LangChain keeps it out of the agent's input and output schemas, so a
  client of a deployed graph cannot forge loads, and the middleware reads only that key. `skillsSession` reads it when
  present and otherwise a custom graph's own `skills` field.
- **OpenAI Agents:** `runOptions(skills)` / `run_options(skills)` turn a call to an unloaded tool into a readable
  refusal instead of a `ModelBehaviorError` that ends the run.
- **Limits:** registry tools may not use a built-in's name; `SKILL.md` and `agents/viewport.yaml` must be regular files
  inside their skill, at most 1 MiB; frontmatter and sidecar YAML at most 65,536 characters (checked before parsing)
  and 64 levels of nesting, measured on the parsed value (quoted brackets are text; core's 256-level cap bounds the
  parse).

### 2026-11-25: over-budget behavior and timing targets

- `on_over_budget` defaults to `"evict"`, and no refusal asks the model to do something it cannot do: model, router and
  trigger loads that still do not fit read "Nothing more can be unloaded to make room. Continue without it." (`evict`)
  or "Continue with the skills already loaded." (`reject`); only code loads get "Unload X first".
- The timing targets in section 10 stay at 500 ms and 1 ms. Shared CI runners are too noisy for a hard gate (549 ms
  TypeScript, 592 ms Python 3.11 on one run), so the timing tests run in a separate, non-blocking CI job that reports
  the measured times; `make perf` runs them locally (warning on a miss) and `VIEWPORT_PERF_ENFORCE=1 make perf`
  enforces them on a quiet machine.

### 2026-11-28: an audit from a fresh clone

- **The same-step rule stays, and the quickstart shows it.** Letting a tool run in the step its skill loads would
  break the guarantee above, and a model-written call carries nothing that tells a parallel call from a sequential
  one. So the quickstart now calls `lookup_order` in the load's step (refused), builds the next prompt, and calls it
  again (runs); the README, the quickstart page and both package READMEs state the rule, and `next_step()` is in the
  API reference.
- **Benchmark reporting.** `bench/RESULTS.md` opens with a summary that says the ratio is an offline token count,
  names the `all-upfront` baseline, and names Anthropic tool search with `defer_loading` as a comparable approach it
  does not measure. `make bench` writes to the untracked `bench/out/`; `make bench-update` refreshes the committed
  reports, so running the benchmark never dirties the tree.

### 2026-11-28: the grant binds every load path

- **`allow` is the eligibility boundary, not a model-only filter.** A skill marked `loading: always` loads only when
  it and everything it requires are inside `allow` ("always, if allowed"); `session.load` from code returns
  `not_allowed` with the same message shape as a refused `load_skill`; trigger skills outside the grant never fire;
  restored state entries outside it are rejected, `manual` ones included. An explicit `always` option naming a skill
  outside `allow` (or needing one) is an options error, because it contradicts the grant; resolved `always` holds only
  the explicit list, and `loading: always` skills are read from the current skills, so `extend` can replace one. A
  derived grant narrows and never widens: a session's or `configure`'s `allow` is intersected with the registry's,
  and `extend` can grant only the tenant's new skills on top of the pack's grant. Found by dogfooding a
  multi-tenant host, where a removed capability still bound its tools through `loading: always`. Pinned by the
  `grant-binds-every-path`, `grant-binds-router-and-replay` and `allow-list` conformance vectors.
- **Nothing outside the grant is visible.** Only tools a granted skill binds (plus ambient tools) are declared to the
  provider, counted, or registered by `session.tools`; a tool only skills outside `allow` bind is unknown to the
  session. Refusals name only skills the session may load, and say "cannot be used in this session" when there are
  none, so the model is never pointed at a load that would fail. A skills root that is itself a skill folder is an
  error (`context.source_is_skill`) instead of an empty registry.
- **Hidden means unknown.** The model's `load_skill` answers a skill outside the grant (or one needing a skill outside
  it) exactly like a name that does not exist (`not_found`, `No skill named "..."`), so a model or an injected prompt
  cannot probe which hidden skills a registry holds; `session.load` from code still returns `not_allowed`. Refusals
  name only skills the model itself may load. Under a pack grant, an `extend` tenant skill binds only its own tools,
  ambient tools and tools a granted pack skill binds. Catalog descriptions are escaped (`&`, `<`, `>`), and a
  `toolName` equal to another built-in tool's name is an options error. Pinned by `hidden-skills-look-unknown`.
- **Adapters honor the grant too.** `session.granted` (skills this session may load by any path) and
  `session.refusal(tool)` (the guard's exact refusal, or nothing for a callable, hidden or unknown tool) are public, so
  adapters that refuse outside the guard cannot drift: the Claude Agent SDK adapter builds servers only for granted
  skills and denies with `refusal`; OpenAI Agents `runOptions` takes the session and answers a hidden tool with the
  SDK's own not-found text. An ambient tool is always registered, even when a hidden skill also binds it. The LangGraph
  adapter checks code loads (`via: manual`) read back from graph state as model loads, because graph state can be
  written from outside the graph (`update_state`); hosts load `manual` skills from their own code each turn.
- **Sent instructions stay counted.** A skill the model loaded leaves its instructions in the transcript, so when it
  is evicted or unloaded its tokens move to the session's `sent` list (persisted in state as `sent`, a `sent` section
  in context-scope prompts) instead of being freed. Eviction of a model-loaded skill frees only its tool schemas, as
  6.4 always said; unloading a code (`session`-tier) load frees its instructions. Under a pack grant, `extend`'s
  `ambient` option obeys the same reachability rule as tenant skills, and a tool object already in the pack counts
  only through the pack. `prompt()` refuses a non-string input with a clear error.
- **State cannot silence a trigger.** A restored `called` list re-applies `tool_called` triggers instead of only
  marking them fired, so writable state (LangGraph) can at most load a granted trigger skill early, never keep a policy
  skill from loading (`restored-called-never-silences-a-trigger`). `lint` reports `triggers` on a skill that is not
  `loading: trigger` as an error (`context.triggers_ignored`), and a listed resource that is not UTF-8 text is refused
  (`context.resource_not_text`) instead of reaching the model as replacement characters.
- **A router or trigger skill is a gate.** The model loads only `loading: model` skills: the catalog, the
  `load_skill` enum, replayed `load_skill` calls and refusals cover `model` skills only. A router picks `router` and
  `model` skills; triggers fire their own skills; dependencies load through the skill that requires them (any skill
  inside `allow` except a `manual` one). Before this a prompt-injected model could name a trigger skill and get its
  tools without the trigger firing. Pinned by `model-cannot-open-a-trigger-or-router-gate`. On Node 25 and later,
  which ship without corepack, `make` falls back to `pnpm` on PATH, and CI runs Node 26.
- **History restores loads, never gates.** Replay used to count any past call to a bound tool as called, so a
  failed or same-step-refused call in honest history (or a forged one) fired a `tool_called` trigger on rebuild.
  Replay now restores only explicit loads: answered `load_skill` calls and input triggers over user messages.
  `tool_called` triggers fire only from calls the live session ran and saw succeed, and persist through
  `session.state` (the LangGraph adapter keeps it in `_skills`). A transcript cannot prove a call succeeded (OpenAI
  formats have no error flag) and a client can write one, so the smaller surface wins over an opt-in trust flag; the
  cost is that the AI SDK adapter, which rebuilds from messages each step, keeps such a load only within its step.
  Pinned by `replay-never-opens-a-tool-called-trigger`.
- **A trigger checks the outcome, not just the call.** Outcomes are values (FOUNDATIONS 4), so a tool that reports
  `{ verified: false }` returns normally and used to fire its `tool_called` trigger. A trigger can now carry `result`,
  a core matcher on the return value; triggers are judged on every live call, so a failed attempt does not use one up,
  and `called` in state is a record only, never re-applied on restore. Dependencies of model and router skills must
  be `model` skills, so a model load cannot pull in a trigger skill through `requires`. Pinned by
  `tool-called-trigger-checks-result` and the skills vectors `trigger-tool-called-with-result` and
  `trigger-result-without-tool`.
- **LangGraph state, router picks and tenants (rounds 10 and 11).** Checking every trigger and router entry in
  LangGraph graph state as a model load broke router and trigger skills there; restoring router entries instead let a
  forged entry load a router skill no router would pick. The rule now: without `trustState` (`trust_state`) only
  model loads are restored from graph state, and the rest is re-derived from facts a forger cannot fake (input
  triggers replay from the messages, the router runs again over the user messages in every model and tool call, so a
  pick from an earlier turn comes back); a
  `tool_called` trigger load is restored only with `trustState`, for hosts whose thread state clients cannot write.
  Core refuses a restored router entry when no router is configured.
- **Claude Agent SDK and trigger loads (round 13).** The adapter re-syncs skill servers after any call that changes
  what is loaded, not only after `load_skill`, and because Claude Code's system prompt is fixed for a query, the
  instructions of a skill a `tool_called` trigger loads arrive in the result of the call that fired it. The cache
  stability claim is scoped to the model's own loads.
- **Preview adapter and the last minors (rounds 14 and 15).** The Claude Agent SDK reports no message boundary, so its
  adapter is a preview in v0.1: a second tool call in the same model message as a skill load may run before the step
  opens; grants still hold. Its always-on server serves every ambient tool, and resource listing skips
  `node_modules` as SECURITY.md says. Round 15 found no blocker and no important issue. Only `model` loads are evictable. Under a pack grant, a tenant skill binds only tools of
  granted `model` or `always` pack skills. `loadSkills(path)` reads no config file unless `config` asks for one. A
  `load_skill` dispatched through `session.call` changes state synchronously before core runs the tool (its events
  are held and published inside core's recording), so parallel calls apply in call order whatever core awaits while
  it validates arguments.
- **Gates hold mid-step and under budget pressure.** A `tool_called` trigger that fires during a step puts its newly
  bound tools in the pending set, like a model load, so a call the model batched behind the verification waits for
  the next step (`trigger-opened-mid-step-waits-for-next-step`). A model load evicts only other model loads, never a
  trigger or router load. The LangGraph adapter checks trigger and router entries in graph state as model loads, so
  a forged thread state cannot open a gate. A tool bound only by a granted trigger, router or code skill is refused as
  "not available right now" instead of "cannot be used in this session". `lint` reports a `tool_called` trigger on a
  tool the registry lacks (an error) and a trigger skill whose tools a model skill also binds (a warning).

### Known limits

- Restored state may list a `trigger` skill whose trigger did not fire in this conversation; it is still checked
  against the grant, so the effect is limited to loading a granted trigger skill early.
- `read_skill_resource` checks the resolved path and size, then reads the file by path; a symlink swapped in between
  (local write access to the skills folder) could read outside the skill. Opening once and checking the open file is
  planned for v0.2.
- Did-you-mean suggestions are case-sensitive (`REFUNDS` gets no hint).
- An `unload()` from code is lost when a session is rebuilt from `messages` (the model's original load replays).
- Tools are treated as immutable once registered (counts and recorded wrappers are cached per tool object).
- Two identical user messages count as one input for triggers and the router (inputs are deduplicated by text).
