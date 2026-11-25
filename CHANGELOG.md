# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).
Both packages (`@viewportai/context` on npm and `viewport-context` on PyPI) are versioned in lockstep.

## [Unreleased]

### Added

- Skill registry that loads Agent Skills folders (`SKILL.md`) with Viewport extension fields in the frontmatter or an
  `agents/viewport.yaml` sidecar.
- Sessions with progressive loading (`always`, `model`, `router`, `trigger`, `manual`), per-skill tool binding and a
  guard middleware that refuses calls to unbound tools.
- Cache-friendly prompt assembly with token budgets, a deterministic estimator and pluggable counters.
- Adapters for Vercel AI SDK, LangChain/LangGraph, Claude Agent SDK, OpenAI Agents SDK and Pydantic AI (Python),
  host-loop helpers for the Anthropic and OpenAI APIs, and renderers for Anthropic, OpenAI and Gemini requests.
- An offline benchmark (`make bench`) over 154 public MCP tool schemas, 36 skills and 50 tasks.
- Testing helpers: scripted model fakes, temporary skill folders, deterministic counters, vitest matchers.
