# Viewport Context

**Start small, load what the task needs.** Agents get worse and more expensive as you hand them more tools and
instructions. Viewport Context lets an agent see a short catalog of skills and one tool, `load_skill`. When it loads
a skill, that skill's instructions arrive and its tools become callable on the next step, and nothing else does.
Every request is assembled inside a token budget, in an order that keeps the provider's prompt cache warm, and every
load is an event you can test. Native in Python and TypeScript, for any agent stack. Viewport Context is part of
[Viewport](https://getviewport.com), open-source building blocks for production agents.

Status: **In development** (not published yet). Apache-2.0.

## Quickstart

Skills are folders with a `SKILL.md` (the open [Agent Skills](https://agentskills.io/specification) format), plus a
few optional fields such as the tools a skill binds:

```markdown
---
name: refunds
description: Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.
tools: [lookup_order, issue_refund]
requires: [support-voice]
---
# Refunds

1. Look up the order. Never refund an order you have not looked up.
...
```

No model and no API key needed to see it work. `session.call` is the single dispatch path every adapter uses, so
calling `load_skill` from code is exactly what happens when the model calls it. `call` is async in both languages: run
the Python lines inside an `async def` (or `python -m asyncio`), as the example file does.

```python
from viewportai import context
from tools import issue_refund, lookup_order, search_docs  # core @tool functions

skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
session = skills.session()

session.prompt("My order A-1001 arrived damaged.").tool_names  # ['load_skill']   8 skills in the catalog
session.prompt().budget  # 450 / 8,000 tokens (ok)

await session.call("load_skill", name="refunds")  # exactly what the model does
session.prompt().tool_names  # ['load_skill', 'lookup_order', 'issue_refund']
await session.call("search_docs", query="damage")  # refused: "search_docs is not available. Load the docs skill first."
```

```ts
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // defineTool({ name: "lookup_order", ... })

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

session.prompt("My order A-1001 arrived damaged.").toolNames; // ["load_skill"]   8 skills in the catalog
session.prompt().budget; // 450 / 8,000 tokens (ok)

await session.call("load_skill", { name: "refunds" }); // exactly what the model does
session.prompt().toolNames; // ["load_skill", "lookup_order", "issue_refund"]
await session.call("search_docs", { query: "damage" }); // refused: "search_docs is not available. Load the docs skill first."
```

Both are runnable files: [examples/python/quickstart](examples/python/quickstart) and
[examples/ts/quickstart](examples/ts/quickstart). Every number in their comments is asserted when they run.

## With your stack

Each adapter takes the shared, immutable registry and returns the framework's own composition unit, composed with
anything you already set. One registry serves every user; the per-conversation session lives where the framework
keeps state (the transcript, graph state, the run context).

```ts
const result = await generateText({ model, prompt, stopWhen: isStepCount(10), ...withSkills(skills) });
```

| Stack | Python | TypeScript | Example |
|---|---|---|---|
| Vercel AI SDK 7 | | `@viewportai/context/ai-sdk` | [ts/ai-sdk](examples/ts/ai-sdk) |
| LangChain v1 / LangGraph | `viewportai.context.langgraph` | `@viewportai/context/langgraph` | [python](examples/python/langgraph), [ts](examples/ts/langgraph) |
| OpenAI Agents SDK | `viewportai.context.openai_agents` | `@viewportai/context/openai-agents` | [python](examples/python/openai-agents), [ts](examples/ts/openai-agents) |
| Claude Agent SDK | `viewportai.context.claude_agent_sdk` | `@viewportai/context/claude-agent-sdk` | [python](examples/python/claude-agent-sdk), [ts](examples/ts/claude-agent-sdk) |
| Pydantic AI | `viewportai.context.pydantic_ai` | | [python/pydantic-ai](examples/python/pydantic-ai) |
| Your own loop on the Anthropic or OpenAI API | `viewportai.context.anthropic`, `.openai` | `@viewportai/context/anthropic`, `/openai` | [python](examples/python/anthropic-loop), [ts](examples/ts/anthropic-loop) |

## What it does that others do not

- **Binding, not just disclosure.** A skill's tools are not in the model's tool list until the skill loads, and a
  call to an unbound tool is refused with a message the model can act on, even when a framework registers every tool
  up front.
- **Cache-aware exposure.** On Anthropic, tools are declared with `defer_loading` and surfaced by `tool_reference`,
  so loading a skill never changes the cached prefix. On OpenAI, `allowed_tools` does the same. Elsewhere tools are
  appended in load order.
- **Budgets as values.** Every prompt reports tokens per section against a budget. Over budget is a result with a
  reason, not a surprise 400. Skills are never silently dropped.
- **Prefix stability you can assert**, and scripted model fakes for every stack, so tests run with no key.

## Benchmark

`make bench` replays 50 tasks over 154 public MCP tool schemas and 36 skills through the engine, with no model.
Results, method and caveats: [bench/RESULTS.md](bench/RESULTS.md). The numbers measure Context's share of the input
tokens, not task quality; a live arm with a real model is planned before any headline number is published.

## Docs and development

Docs: [docs/](docs) (published at docs.getviewport.com/context). Design: [DESIGN.md](DESIGN.md).

```sh
make setup   # pnpm (corepack) and uv
make check   # lint, types, tests, conformance (both languages), build, examples, docs
make perf    # timing targets (1,000 skills load in under 500 ms, prompt() under 1 ms p50): prints, warns on a miss
VIEWPORT_PERF_ENFORCE=1 make perf   # on a quiet machine: a miss fails
```

Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Security: [SECURITY.md](SECURITY.md).
