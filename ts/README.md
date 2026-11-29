# @viewportai/context

Progressive skill loading and per-skill tool binding for agents (TypeScript). The model starts with a short catalog and
one tool, `load_skill`; each skill's instructions and tools arrive only when it loads, inside a token budget. The
Python package `viewport-context` implements the same spec, pinned by shared conformance vectors.

```sh
npm install @viewportai/context @viewportai/core   # or: pnpm add @viewportai/context @viewportai/core
```

Node 22 or newer, ESM only. To build from source, see https://github.com/viewportai/context#from-source.

```ts
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // your core tools

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();
console.log(session.prompt("My order A-1001 arrived damaged.").toolNames); // [ 'load_skill' ]
await session.call("load_skill", { name: "refunds" }); // exactly what the model does
console.log(session.prompt().toolNames); // [ 'load_skill', 'lookup_order', 'issue_refund' ]
```

A skill's tools become callable in the next step, once a new prompt is built, so the model reads the instructions
first; a tool called in the same step as its skill's load is refused with a message to call it next step.

Adapters: `@viewportai/context/ai-sdk`, `/langgraph`, `/openai-agents`, `/claude-agent-sdk` (preview), `/anthropic`,
`/openai`,
`/otel`; test helpers in `@viewportai/context/testing`.

Docs, examples and the design: https://github.com/viewportai/context. License: Apache-2.0.
