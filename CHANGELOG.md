# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
Both packages (`@viewportai/context` on npm and `viewport-context` on PyPI) are versioned in lockstep.

## [0.1.1] - 2026-11-30

Docs and packaging: registry-first install instructions, runnable quickstarts in the npm and PyPI READMEs, and corrected status text. No code changes.

## [0.1.0] - 2026-11-29

First release of `@viewportai/context` (npm) and `viewport-context` (PyPI), one spec in two languages.

### Known limits

- Did-you-mean suggestions are case-sensitive (`REFUNDS` gets no hint).
- An `unload()` from code is lost when a session is rebuilt from `messages` (the model's original load replays).
- Tools are treated as immutable once registered (counts and recorded wrappers are cached per tool object).
- Two identical user messages count as one input for triggers and the router (inputs are deduplicated by text).
- Python reads resource files synchronously, so a read near the 1 MiB cap briefly blocks the event loop.
- Error links point to `docs.getviewport.com/errors/...`, which is published with the docs site.
- Prompt-cache stability (`defer_loading` and `tool_reference` blocks) is tested against rendered requests offline,
  not yet against the live Anthropic API.
- Python tools are core `Tool(...)` values; there is no `define_tool` helper yet (TypeScript has `defineTool`).
- `tool_called` triggers are not rebuilt from history. Adapters that rebuild the session from messages on every step
  (the Vercel AI SDK) therefore keep a `tool_called` trigger load only within the step that ran the tool; use input
  triggers or a code load there, or keep `session.state`.
- In LangGraph without `trustState`, a `tool_called` trigger load is not restored on later model or tool calls, so the
  tools it gates are not usable, and the router runs again over the user messages on every model and tool call
  (costly with a model-based router); set `trustState` when clients cannot write thread state.
- The Claude Agent SDK adapter is a preview: the SDK reports no message boundary, so a second tool call in the same
  model message as a skill load may run before the step opens; grants still hold, so only tools of allowed skills can
  run. It needs
  `attach(query)` to enable skill servers as skills load; a failed server toggle is not reported.
- `tool_called` triggers do not carry across steps in the Pydantic AI adapter either: each tool call runs in a session
  rebuilt from the messages, so the tools such a trigger gates are not offered on later steps.
- Only skills the model loads list their resource files (`<skill_resources>` in the load result); `always`, router,
  trigger and code loads do not, though `read_skill_resource` still reads a listed path.
- Prompt-cache stability holds for the model's own loads; a router, trigger or code load changes the session tier
  and binds tools outright, so it changes the cached prefix from that request on.
- Security-relevant limits are listed in [SECURITY.md](SECURITY.md#known-limits).

### Added

- A session's `allow` list is a grant on every load path: model, code (`session.load` returns `not_allowed`),
  triggers, the router, `loading: always`, `requires` chains and restored state. A session's or `configure`'s `allow`
  narrows the registry's grant (intersection), never widens it. Tools and skills outside the grant are never declared
  to the provider or named in refusals, and `load_skill` answers them like unknown names. Under a pack grant, an
  `extend` tenant skill binds only its own tools, ambient tools and tools of granted pack skills. Adapters (Claude
  Agent SDK servers and denials, OpenAI Agents `runOptions(session)`) follow the same grant, through the new
  `session.granted` and `session.refusal(tool)`. The LangGraph adapter treats code loads read back from graph state as
  model loads.
- Budgets keep counting the instructions of model-loaded skills after eviction or unload (`sent` in state and
  prompts): evicting a model load frees only its tool schemas.
- Restored `called` lists re-apply `tool_called` triggers; `lint` errors on `triggers` without `loading: trigger`;
  non-UTF-8 resources are refused.
- The model loads only `loading: model` skills: `router` and `trigger` skills stay out of the catalog and the
  `load_skill` enum, so a trigger is a gate the model cannot open by naming it.
- Replayed history restores only explicit loads (answered `load_skill` calls, input triggers): tool calls in a history
  never fire `tool_called` triggers, which fire only from calls the live session ran and saw succeed.
- `tool_called` triggers take an optional `result` matcher on the tool's return value, are judged on every call (a
  failed attempt does not use them up), and `requires` dependencies of model and router skills must be `model`
  skills (`lint` warns with `context.requires_gated`).
- A tool bound by a `tool_called` trigger mid-step waits for the next step; a model load never evicts a trigger or
  router load; the LangGraph adapter checks trigger and router entries in graph state as model loads; `lint` reports
  `context.trigger_tool_unknown` and `context.trigger_gate_open`.
- LangGraph: without `trustState`, only model loads are restored from graph state; input triggers replay from the
  messages and the router runs again over the user messages on each call. A restored router entry is refused when no
  router is configured, and a cancelled `load_skill` call loads nothing. Only model loads are evictable. `loadSkills(path)` / `load_skills(path)` read no config file
  unless `config` is set (a config file runs as code and can widen where skills come from).

- Skills as Agent Skills folders (`SKILL.md`), with Viewport fields (`tools`, `requires`, `loading`, `triggers`,
  `priority`, `budget`) in the frontmatter or an `agents/viewport.yaml` sidecar. Strict validation that reports every
  problem with file and line; a lenient mode for third-party folders.
- Sessions: progressive loading (`always`, `model` through `load_skill`, `router`, `trigger`, `manual`), per-skill tool
  binding enforced twice (what the model sees, and a guard middleware that refuses unbound calls), and tools that become
  callable on the model's next step after their skill loads.
- Prompt assembly in cache tiers (`static`, `session`, `turn`) with token budgets, a deterministic estimator, pluggable
  counters (tiktoken, provider counting endpoints), eviction by default and readable refusals.
- Exposure modes per provider: `bound`, `deferred` (Anthropic `defer_loading` and `tool_reference`) and `allowed`
  (OpenAI `allowed_tools`), with renderers for Anthropic, OpenAI and Gemini requests.
- Sessions rebuilt from any transcript shape (Anthropic, OpenAI Chat and Responses, AI SDK, LangChain, Pydantic AI,
  OpenAI Agents history), with strict replay rules; restored state is checked (`session.rejected`).
- Adapters: Vercel AI SDK (TypeScript), LangChain v1 / LangGraph, OpenAI Agents SDK, Claude Agent SDK (preview),
  Pydantic AI (Python), and helpers for hand-written Anthropic and OpenAI tool-use loops.
- Per-tenant registries: `SkillRegistry.extend` layers tenant skills and tools over a shared pack.
- A `viewport-context` CLI in both languages (`lint`, `inspect`, `prompt`, `export`).
- Testing helpers: scripted models for each framework, fake skills and tools, deterministic counters, vitest matchers
  and pytest fixtures.
- A cross-language conformance suite (`spec/conformance`), 20 runnable examples with no API keys, docs, and an offline
  benchmark (`make bench`, a token count with no model called) over 154 public MCP tool schemas, 36 skills and 50
  tasks.
