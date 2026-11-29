# @viewportai/context

Progressive skill loading and per-skill tool binding for agents (TypeScript). The model starts with a short catalog and
one tool, `load_skill`; each skill's instructions and tools arrive only when it loads, inside a token budget. The
Python package `viewport-context` implements the same spec, pinned by shared conformance vectors.

```sh
npm install @viewportai/context @viewportai/core   # or: pnpm add @viewportai/context @viewportai/core
```

Node 22 or newer, ESM only. To build from source, see https://github.com/viewportai/context#from-source.

## Quickstart

Runs with no API key. In an empty folder, install the packages (see above), then create these files.

Two skills, one folder each:

`skills/refunds/SKILL.md`

```markdown
---

name: refunds
description: Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.
tools: [lookup_order, issue_refund]
---

# Refunds

Look up the order first. Refund the order total for damaged or wrong items. Refunds over $100 need a human.
```

`skills/docs/SKILL.md`

```markdown
---

name: docs
description: Answer how-to questions from the help center. Use for questions about features and settings.
tools: [search_docs]
---

# Help center

Search before you answer. If nothing matches, say so instead of guessing.
```

`tools.mts`

```ts
import { defineTool } from "@viewportai/core";

// Wire names (`lookup_order`) are what SKILL.md files bind, not the variable names.
export const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id.",
  input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  execute: async ({ order_id }: { order_id: string }) => ({ order_id, status: "delivered", total: 42.5 }),
});

export const issueRefund = defineTool({
  name: "issue_refund",
  description: "Refund an order, in dollars.",
  input_schema: {
    type: "object",
    properties: { order_id: { type: "string" }, amount: { type: "number", minimum: 0 } },
    required: ["order_id", "amount"],
  },
  execute: async ({ order_id }: { order_id: string }) => ({ refund_id: `R-${order_id}` }),
});

export const searchDocs = defineTool({
  name: "search_docs",
  description: "Search the help center.",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  execute: async ({ query }: { query: string }) => [`How to report ${query}`],
});
```

`main.mts`

```ts
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.mts";

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

console.log(session.prompt("My order A-1001 arrived damaged.").toolNames); // [ 'load_skill' ]
await session.call("load_skill", { name: "refunds" }); // exactly what the model does
const early = await session.call("lookup_order", { order_id: "A-1001" }); // same step as the load
console.log(early.content); // refused: call it in the next step
console.log(session.prompt().toolNames); // [ 'load_skill', 'lookup_order', 'issue_refund' ]
const order = await session.call("lookup_order", { order_id: "A-1001" });
console.log(order.content); // {"order_id":"A-1001","status":"delivered","total":42.5}
const refused = await session.call("search_docs", { query: "damage" });
console.log(refused.content); // search_docs is not available. Load the docs skill first.
```

Run it with `npx tsx main.mts` (or `node main.mts` on Node 22.18 or later, which strips types itself). Use the `.mts`
extension, or set `"type": "module"` in `package.json`, because the packages are ESM only.

Output:

```text
[ 'load_skill' ]
lookup_order is not available yet: the refunds skill was loaded in this same step. Read its instructions, then call lookup_order in your next step.
[ 'load_skill', 'lookup_order', 'issue_refund' ]
{"order_id":"A-1001","status":"delivered","total":42.5}
search_docs is not available. Load the docs skill first.
```

A skill's tools become callable in the next step, once a new prompt is built, so the model reads the instructions
first; a tool called in the same step as its skill's load is refused with a message to call it next step.

Adapters: `@viewportai/context/ai-sdk`, `/langgraph`, `/openai-agents`, `/claude-agent-sdk` (preview), `/anthropic`,
`/openai`,
`/otel`; test helpers in `@viewportai/context/testing`.

## CLI

The package installs a `viewport-context` command that lints skills, prints per-skill token costs and shows the request
a session would send. Without installing: `npx -p @viewportai/context viewport-context --help`.

```sh
npx -p @viewportai/context viewport-context lint skills
npx -p @viewportai/context viewport-context inspect skills
```

Docs, examples and the design: https://github.com/viewportai/context. License: Apache-2.0.
