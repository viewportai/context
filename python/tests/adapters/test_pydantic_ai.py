from __future__ import annotations

import contextlib
import types
from typing import Any

from pydantic_ai import Agent
from pydantic_ai.messages import ModelMessage, ModelResponse, TextPart, ToolCallPart
from pydantic_ai.models.function import AgentInfo, FunctionModel
from viewportai.core import trace

from viewportai.context.pydantic_ai import with_skills
from viewportai.context.testing import call, load, say, script

from .support import RAN, REFUND_TOOLS, events_of, support


def scripted(s: Any) -> tuple[FunctionModel, list[list[str]], list[str]]:
    """A FunctionModel that replays a Context script, recording the tool names and instructions of each request."""
    seen: list[list[str]] = []
    instructions: list[str] = []
    steps = list(s.steps)

    async def respond(messages: list[ModelMessage], info: AgentInfo) -> ModelResponse:
        seen.append([t.name for t in info.function_tools])
        instructions.append(info.instructions or "")
        step = steps.pop(0)
        if step.kind == "say":
            return ModelResponse(parts=[TextPart(step.text)])
        name, args = ("load_skill", {"name": step.skill}) if step.kind == "load" else (step.tool, step.args)
        return ModelResponse(parts=[ToolCallPart(name, args, tool_call_id=f"call_{len(seen)}")])

    return FunctionModel(respond), seen, instructions


def refund_script():
    return script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refund on its way."))


async def test_tools_appear_only_after_load_skill() -> None:
    model, seen, instructions = scripted(refund_script())
    agent = Agent(model, toolsets=[with_skills(support())])
    result = await agent.run("My order A-1001 arrived damaged.")
    assert seen[0] == ["load_skill"]
    assert seen[1] == REFUND_TOOLS
    assert seen[2] == REFUND_TOOLS
    assert "<available_skills>" in instructions[0]
    assert result.output == "Refund on its way."


async def test_unbound_call_is_refused_and_the_tool_never_runs() -> None:
    RAN.clear()
    toolset = with_skills(support())
    ctx = types.SimpleNamespace(messages=[], tool_call_id="c1", deps=None)
    out = await toolset.call_tool("issue_refund", {"order_id": "A-1", "amount": 5}, ctx, None)
    assert out == "issue_refund is not available. Load the refunds skill first."
    assert RAN == []
    # and through the agent: the model is never offered the tool, so Pydantic AI itself rejects the call
    model, seen, _ = scripted(script(call("issue_refund", order_id="A-1001", amount=5), say("Sorry.")))
    agent = Agent(model, toolsets=[toolset])
    with contextlib.suppress(Exception):
        await agent.run("Refund A-1001")
    assert "issue_refund" not in seen[0]
    assert RAN == []


async def test_skill_load_event_lands_in_a_trace_scope() -> None:
    model, _, _ = scripted(refund_script())
    agent = Agent(model, toolsets=[with_skills(support())])
    with trace() as t:
        await agent.run("Refund A-1001")
    loads = events_of(t, "skill_load")
    assert loads
    assert loads[0].skill == "refunds"
    assert loads[0].via == "model"
    assert loads[0].status == "loaded"


async def test_state_from_and_message_history_continue_a_conversation() -> None:
    reg = support()
    preloaded = reg.session()
    preloaded.load("docs")
    model, seen, _ = scripted(script(say("one"), say("two")))
    agent = Agent(model, toolsets=[with_skills(reg, state_from=lambda ctx: preloaded.state)])
    first = await agent.run("hi")
    assert seen[0] == ["load_skill", "search_docs", "draft_reply"]
    assert first.output == "one"
    second = await agent.run("again", message_history=first.all_messages())
    assert second.output == "two"
    assert seen[1][0] == "load_skill"
