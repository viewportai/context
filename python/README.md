# viewport-context

Progressive skill loading and per-skill tool binding for agents (Python, import `viewportai.context`). The model starts
with a short catalog and one tool, `load_skill`; each skill's instructions and tools arrive only when it loads, inside a
token budget. The npm package `@viewportai/context` implements the same spec, pinned by shared conformance vectors.

```sh
pip install viewport-context   # or: uv add viewport-context
```

Python 3.11 or newer. To build from source, see https://github.com/viewportai/context#from-source.

```python
import asyncio

from tools import issue_refund, lookup_order, search_docs  # your core tools
from viewportai import context


async def main() -> None:
    skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
    session = skills.session()
    print(session.prompt("My order A-1001 arrived damaged.").tool_names)  # ['load_skill']
    await session.call("load_skill", name="refunds")  # exactly what the model does
    print(session.prompt().tool_names)  # ['load_skill', 'lookup_order', 'issue_refund']


asyncio.run(main())
```

A skill's tools become callable in the next step, once a new prompt is built, so the model reads the instructions
first; a tool called in the same step as its skill's load is refused with a message to call it next step.

Adapters (extras): `viewportai.context.langgraph`, `.openai_agents`, `.claude_agent_sdk` (preview), `.pydantic_ai`,
`.anthropic`,
`.openai`; test helpers in `viewportai.context.testing` and pytest fixtures (`tmp_skills`, `skills`, `skill_events`).

Docs, examples and the design: https://github.com/viewportai/context. License: Apache-2.0.
