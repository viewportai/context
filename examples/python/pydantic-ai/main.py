"""Pydantic AI: a toolset that grows as skills load. A scripted FunctionModel stands in for a real one (no key)."""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402

from pydantic_ai import Agent  # noqa: E402
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart  # noqa: E402
from pydantic_ai.models.function import AgentInfo, FunctionModel  # noqa: E402
from viewportai.context.pydantic_ai import with_skills  # noqa: E402

# Stands in for a real model: plays the script and records the tools each request offered.
seen: list[list[str]] = []
steps = list(script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refunded.")).steps)


async def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
    seen.append([t.name for t in info.function_tools])
    step = steps.pop(0)
    if step.kind == "say":
        return ModelResponse(parts=[TextPart(step.text)])
    name, args = ("load_skill", {"name": step.skill}) if step.kind == "load" else (step.tool, step.args)
    return ModelResponse(parts=[ToolCallPart(name, args, tool_call_id=f"call_{len(seen)}")])


async def main() -> None:
    # region agent
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])
    prompt = "My order A-1001 arrived damaged."

    agent = Agent(FunctionModel(respond), toolsets=[with_skills(skills)])
    result = await agent.run(prompt)
    # endregion

    print(seen)  # what the model could call at each step
    assert seen[0] == ["load_skill"]
    assert seen[1] == ["load_skill", "lookup_order", "issue_refund"]
    assert result.output == "Refunded."


asyncio.run(main())
