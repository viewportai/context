# Viewport Context

[![ci](https://github.com/viewportai/context/actions/workflows/ci.yml/badge.svg)](https://github.com/viewportai/context/actions/workflows/ci.yml)

Progressive skill loading and per-skill tool binding for agents, in Python and TypeScript: the model starts with a
short catalog and one tool, and each skill's instructions and tools arrive only when it loads, inside a token budget.

## What it does

Skills are folders with a `SKILL.md` in the open [Agent Skills](https://agentskills.io/specification) format, plus a
`tools` list naming the tools the skill binds:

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

A session starts with only `load_skill`. Loading a skill binds its tools; calling a tool whose skill is not loaded is
refused without running. A skill's tools become callable in the next step, so the model reads the instructions before it
uses them: a tool called in the same step as its skill's load (parallel calls in one model message) is refused with a
message telling the model to call it next step (except in the Claude Agent SDK adapter, a preview: there a second tool
call in the same model message as a skill load may run before the step opens; grants still hold, so only tools of
allowed skills can run). A step starts each time a prompt is built, which an agent loop does before every model call; in
a script, build the prompt or call `session.next_step()` (`nextStep()`). `session.call` is the dispatch path every
adapter uses, so this is exactly what happens when the model calls `load_skill`. No model and no API key:

```python
import asyncio

from tools import issue_refund, lookup_order, search_docs  # core Tool values, in tools.py next to this file
from viewportai import context


async def main() -> None:
    skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
    session = skills.session()

    print(session.prompt("My order A-1001 arrived damaged.").tool_names)  # ['load_skill']   8 skills in the catalog
    print(session.prompt().budget)  # 450 / 8,000 tokens (ok)

    await session.call("load_skill", name="refunds")  # exactly what the model does
    early = await session.call("lookup_order", order_id="A-1001")  # same step as the load
    print(early.content)  # lookup_order is not available yet: the refunds skill was loaded in this same step. ...
    print(session.prompt().tool_names)  # ['load_skill', 'lookup_order', 'issue_refund']   the next step starts here
    order = await session.call("lookup_order", order_id="A-1001")
    print(order.content)  # {"order_id":"A-1001","status":"delivered","total":42.5}
    refused = await session.call("search_docs", query="damage")
    print(refused.content)  # search_docs is not available. Load the docs skill first.
    print(session.prompt().explain())


asyncio.run(main())
```

```ts
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // defineTool({ name: "lookup_order", ... })

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

console.log(session.prompt("My order A-1001 arrived damaged.").toolNames); // [ 'load_skill' ]   8 skills in the catalog
console.log(String(session.prompt().budget)); // 450 / 8,000 tokens (ok)

await session.call("load_skill", { name: "refunds" }); // exactly what the model does
const early = await session.call("lookup_order", { order_id: "A-1001" }); // same step as the load
console.log(early.content); // lookup_order is not available yet: the refunds skill was loaded in this same step. ...
console.log(session.prompt().toolNames); // [ 'load_skill', 'lookup_order', 'issue_refund' ]   the next step starts here
const order = await session.call("lookup_order", { order_id: "A-1001" });
console.log(order.content); // {"order_id":"A-1001","status":"delivered","total":42.5}
const refused = await session.call("search_docs", { query: "damage" });
console.log(refused.content); // search_docs is not available. Load the docs skill first.
console.log(session.prompt().explain());
```

Both are complete programs: [examples/python/quickstart](examples/python/quickstart) and
[examples/ts/quickstart](examples/ts/quickstart), next to their `tools` file and `skills/` folder. The folder has nine
skills; the catalog lists eight because `support-voice` is `loading: always`, so it sits in the system prompt instead.
Run, they print (the Python version prints Python lists, otherwise the same bytes):

```text
[ 'load_skill' ]
450 / 8,000 tokens (ok)
lookup_order is not available yet: the refunds skill was loaded in this same step. Read its instructions, then call lookup_order in your next step.
[ 'load_skill', 'lookup_order', 'issue_refund' ]
{"order_id":"A-1001","status":"delivered","total":42.5}
search_docs is not available. Load the docs skill first.
prompt (estimate)
  static     skill:support-voice                    35
  static     catalog                               305
  transcript skill:refunds                          75
  request    tools                                 255
  tools: load_skill, lookup_order, issue_refund  deferred: 1
  budget: 670 / 8,000 tokens (ok)
```

A session's `allow` list is a grant, enforced on every path that loads a skill: the model's `load_skill`,
`session.load` from code, triggers, the router, `loading: always`, `requires` chains and restored state. A skill
outside it, or one that requires a skill outside it, never loads, and the model never sees it: its tools are not
declared to the provider or registered with a framework (unless a granted skill or `ambient` also binds them), no
refusal names it, and `load_skill` answers its name like one that does not exist.

## Install

```sh
npm install @viewportai/context @viewportai/core   # or: pnpm add @viewportai/context @viewportai/core
pip install viewport-context                        # or: uv add viewport-context
```

The TypeScript package needs Node 22 or later and is ESM only. Run a TypeScript file with `npx tsx file.mts` (or `node file.mts` on Node 22.18 or later, which strips types
itself); the runnable quickstart is in the [npm README](https://github.com/viewportai/context/blob/main/ts/README.md#quickstart).

Both packages install a `viewport-context` command (lint skills, per-skill token costs, preview a request). Try it without
installing: `npx -p @viewportai/context viewport-context --help`, or `viewport-context --help` after `pip install`. The Python package needs Python 3.11 or later. Adapters
for LangGraph, the OpenAI Agents SDK and others are optional: install the framework you use alongside.

### From source

To run the examples or work on Context itself, clone it next to a checkout of
[viewportai/core](https://github.com/viewportai/core) (Node 22.18 or later with corepack, Python 3.11+,
[uv](https://docs.astral.sh/uv/)). tsup 9, the build tool, declares Node 22.18 or later; the package itself runs on
Node 22.

```sh
git clone https://github.com/viewportai/core.git
git clone https://github.com/viewportai/context.git
cd core && corepack pnpm install && corepack pnpm --dir ts run build && cd ..
cd context && make setup && make build
```

Node 25 and later ship without corepack: run `npm install -g corepack` first, or install pnpm 10 and use `pnpm` in
place of `corepack pnpm` (`make` falls back to `pnpm` on its own). pnpm may print "Ignored build scripts: esbuild";
that is expected and needs no action.

The packages under `examples/` and `bench/` depend on `@viewportai/context` with `workspace:*`, which links this checkout.
To copy an example out of the repo, change that to `^0.1.0`.

## Getting started in 5 minutes

From a source clone (`context/`, where the block above leaves you), with no API keys:

```sh
cd examples/ts/quickstart && node --experimental-strip-types main.ts && cd ../../..
cd examples/python/quickstart && uv run --project ../../../python --all-extras python main.py && cd ../../..
make examples   # all 20 examples, both languages
```

Node releases before 22.18 print an `ExperimentalWarning` about type stripping; that is expected. To run any example linked below on its
own, cd into its folder and run the TypeScript or Python quickstart command above.

The TypeScript quickstart, run as is: `lookup_order` is refused in the step its skill loads, then runs in the next one.

![A terminal runs the TypeScript quickstart. It prints the starting tool list with only load_skill and a 450 of 8,000 token budget, then the refusal of lookup_order called in the same step as the refunds load, then the next step's tools (load_skill, lookup_order, issue_refund), the order lookup result, the refusal of search_docs, and the prompt's token breakdown at 670 of 8,000 tokens.](docs/assets/context-quickstart.gif)

The CLI shows the same thing for any skills folder: per-skill token costs, and what a request carries before and after
a skill loads (estimated counts).

![A terminal runs viewport-context inspect on the quickstart skills, printing each skill's catalog, instruction and tool token costs and the tools it binds. Then viewport-context prompt shows a request for a user message with only load_skill at 460 tokens, and a request after loading refunds, with lookup_order and issue_refund bound and the refunds instructions added, at 591 tokens.](docs/assets/context-cli.gif)

Then open `examples/ts/quickstart/skills/` and add a skill folder, or point `loadSkills` / `load_skills` at your own.

## Use cases

- **A support agent under a token budget.** Per-request extras give way by priority, and a skill load that does not
  fit evicts an older one, or is refused with a message the model can act on.
  [support-budget](examples/ts/support-budget) ([Python](examples/python/support-budget))
- **The model loads skills inside a real agent loop.** One spread for the Vercel AI SDK, one middleware for LangChain v1
  / LangGraph, an agent clone for the OpenAI Agents SDK, in-process MCP servers for the Claude Agent SDK (preview), a
  toolset for Pydantic AI. [ai-sdk](examples/ts/ai-sdk), [langgraph](examples/ts/langgraph)
  ([Python](examples/python/langgraph)), [openai-agents](examples/python/openai-agents),
  [claude-agent-sdk](examples/python/claude-agent-sdk), [pydantic-ai](examples/python/pydantic-ai)
- **Keeping the provider's prompt cache warm.** Tool names and order are stable, and Anthropic tools are declared with
  `defer_loading`, so by construction a model's `load_skill` never changes the request's tools array or cached system
  blocks (router, trigger and code loads go into the session tier and do); a test counts prefix changes over a
  scripted run (offline, not against the live API).
  [tool-stability](examples/ts/tool-stability) ([Python](examples/python/tool-stability))
- **A durable runtime.** A hand-built LangGraph graph whose model call runs in a DBOS step; Context's own work is pure,
  so a replay rebuilds the same state without calling the model again.
  [langgraph-durable](examples/python/langgraph-durable) ([TypeScript](examples/ts/langgraph-durable))
- **Testing context behavior like any other code.** A scripted model, fake skills and a word counter assert which
  skills loaded, which calls were refused, and that every request fit. [testing](examples/ts/testing)
  ([Python](examples/python/testing))

## How it fits with Viewport

Viewport is a set of small open-source packages for building agents that act. Context is built on core: its tools are
core tools, its guard is a core tool middleware, and every load, unload and prompt assembly is a core trajectory event
(`skill_load`, `skill_unload`, `context_assembly`) that lands in a `trace()` scope.

| Package | What it is |
|---|---|
| [core](https://github.com/viewportai/core) | Shared runtime: schemas, the matcher engine, errors, tools and middleware, the event sink |
| [evals](https://github.com/viewportai/evals) | Declarative evals for agent trajectories, with replay fixtures and CI gates |
| [hitl](https://github.com/viewportai/hitl) | Human approval and policy gates before an agent's side effects |
| **context** | This package: progressive skill loading, per-skill tool binding, token budgets |
| [daemon](https://github.com/viewportai/daemon) | Run and supervise coding agents on your own machines |
| [relay](https://github.com/viewportai/relay) | Connect daemons on many machines to one place over WebSockets |
| [console](https://github.com/viewportai/console) | A local, self-hostable control plane for daemons, approvals and eval runs |

## Docs

The Context docs (concepts, a guide per framework, the API reference) live in [docs/](docs) and will be published to
[docs.getviewport.com](https://docs.getviewport.com). The design and its decisions are in
[DESIGN.md](DESIGN.md), and the offline benchmark (a token count against an all-upfront baseline, no model
called) and its caveats in [bench/RESULTS.md](bench/RESULTS.md).

## Status

v0.1.0, released 2026-11-29 on npm and PyPI; see CHANGELOG for known limits.

| Area | Status |
|---|---|
| Skill format, sessions, binding guard, budgets, prompt assembly (TypeScript and Python) | Built |
| Cross-language conformance suite | Built |
| Adapters: AI SDK, LangChain / LangGraph, OpenAI Agents, Pydantic AI, Anthropic and OpenAI loops | Built |
| Claude Agent SDK adapter: A second tool call in the same model message as a skill load may run before the step opens; grants still hold, so only tools of allowed skills can run | Preview |
| Per-tenant registries (`extend`), CLI, testing helpers, offline benchmark | Built |
| Benchmark run with a live model (quality, not just tokens) | Planned |
| Mastra adapter, Gemini adapter, refusal reasons, section provenance in events | Planned |

## License

Apache-2.0. See [LICENSE](LICENSE).
