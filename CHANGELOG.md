# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
Both packages (`@viewportai/context` on npm and `viewport-context` on PyPI) are versioned in lockstep.

## [0.1.0] - Unreleased

First release of `@viewportai/context` (npm) and `viewport-context` (PyPI), one spec in two languages.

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
- Adapters: Vercel AI SDK (TypeScript), LangChain v1 / LangGraph, OpenAI Agents SDK, Claude Agent SDK, Pydantic AI
  (Python), and helpers for hand-written Anthropic and OpenAI tool-use loops.
- Per-tenant registries: `SkillRegistry.extend` layers tenant skills and tools over a shared pack.
- A `viewport-context` CLI in both languages (`lint`, `inspect`, `prompt`, `export`).
- Testing helpers: scripted models for each framework, fake skills and tools, deterministic counters, vitest matchers
  and pytest fixtures.
- A cross-language conformance suite (`spec/conformance`), 20 runnable examples with no API keys, docs, and an offline
  benchmark (`make bench`, a token count with no model called) over 154 public MCP tool schemas, 36 skills and 50
  tasks.
