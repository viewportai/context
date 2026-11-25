"""LangChain v1 / LangGraph: a middleware. Loaded skills live in graph state and survive checkpoints."""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402

from langchain.agents import create_agent  # noqa: E402
from langgraph.checkpoint.memory import InMemorySaver  # noqa: E402
from viewportai.context.langgraph import scripted_model, with_skills  # noqa: E402


async def main() -> None:
    # region agent
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])
    model = scripted_model(script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refunded.")))

    agent = create_agent(model, tools=[], middleware=[with_skills(skills)], checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "customer-42"}}
    out = await agent.ainvoke({"messages": [{"role": "user", "content": "My order A-1001 arrived damaged."}]}, config)
    # endregion

    print(model.bound_tools)  # what the model could call at each step
    assert model.bound_tools[0] == ["load_skill"]
    assert model.bound_tools[1] == ["load_skill", "lookup_order", "issue_refund"]
    assert "_skills" not in out  # private: a client of the agent can neither read nor write the loaded skills
    saved = await agent.aget_state(config)
    assert [e["name"] for e in saved.values["_skills"]["loaded"]] == ["refunds"]


asyncio.run(main())
