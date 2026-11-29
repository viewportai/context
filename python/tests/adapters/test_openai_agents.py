from __future__ import annotations

import types
from typing import Any

import pytest
from agents import Agent, RunContextWrapper, Runner, function_tool
from agents.exceptions import ModelBehaviorError
from agents.tool_context import ToolContext
from viewportai.core import trace

from viewportai.context import Skill, SkillRegistry
from viewportai.context.openai_agents import core_tools, run_options, scripted_model, with_skills
from viewportai.context.testing import call, load, say, script

from .support import RAN, REFUND_TOOLS, events_of, support


def refund_script():
    return script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refund on its way."))


async def test_tools_enable_after_load_skill() -> None:
    reg = support()
    model = scripted_model(refund_script())
    agent = with_skills(reg, Agent(name="support", instructions="Base.", model=model))
    result = await Runner.run(agent, "My order A-1001 arrived damaged.", context=reg.session())
    assert model.tool_names[0] == ["load_skill"]
    assert model.tool_names[1] == REFUND_TOOLS
    assert str(result.final_output) == "Refund on its way."
    assert model.requests[0]["instructions"].startswith("Base.\n\n")
    assert "<available_skills>" in model.requests[0]["instructions"]


async def test_unbound_call_is_refused_and_the_tool_never_runs() -> None:
    RAN.clear()
    reg = support()
    model = scripted_model(script(call("issue_refund", order_id="A-1001", amount=5), say("Sorry.")))
    agent = with_skills(reg, Agent(name="support", model=model))
    # the SDK itself rejects a call to a disabled tool...
    with pytest.raises(ModelBehaviorError):
        await Runner.run(agent, "Refund A-1001", context=reg.session())
    # ...and the guard refuses it even when something invokes the tool directly
    session = reg.session()
    declared = next(t for t in agent.tools if t.name == "issue_refund")
    ctx = ToolContext(context=session, tool_name="issue_refund", tool_call_id="c1", tool_arguments="{}")
    out = await declared.on_invoke_tool(ctx, '{"order_id": "A-1001", "amount": 5}')
    assert out == "issue_refund is not available. Load the refunds skill first."
    assert RAN == []


async def test_skill_load_event_lands_in_a_trace_scope() -> None:
    reg = support()
    agent = with_skills(reg, Agent(name="support", model=scripted_model(refund_script())))
    with trace() as t:
        await Runner.run(agent, "Refund", context=reg.session())
    loads = events_of(t, "skill_load")
    assert loads
    assert loads[0].skill == "refunds"
    assert loads[0].status == "loaded"


async def test_clone_does_not_mutate_the_agent_and_needs_a_session() -> None:
    reg = support()
    agent = Agent(name="a", instructions="Base.", model=scripted_model(refund_script()))
    clone = with_skills(reg, agent)
    assert agent.tools == []
    assert clone is not agent
    assert len(clone.tools) == 5
    with pytest.raises(TypeError, match="no Context session"):
        await Runner.run(clone, "x", context=None)
    with pytest.raises(TypeError, match="both on the agent"):

        @function_tool
        def lookup_order() -> str:
            """x"""
            return "x"

        with_skills(reg, Agent(name="a", tools=[lookup_order]))


async def test_session_from_and_own_tools_and_callable_instructions() -> None:
    @function_tool
    def ping() -> str:
        """Ping."""
        return "pong"

    class Ctx:
        def __init__(self, session: Any) -> None:
            self.skills = session

    reg = support()
    model = scripted_model(refund_script())

    def instructions(rc: RunContextWrapper[Any], agent: Any) -> str:
        return "Dynamic."

    agent = with_skills(
        reg, Agent(name="a", tools=[ping], instructions=instructions, model=model), session_from=lambda c: c.skills
    )
    await Runner.run(agent, "go", context=Ctx(reg.session()))
    assert model.tool_names[0] == ["ping", "load_skill"]
    assert model.requests[0]["instructions"].startswith("Dynamic.\n\n")


async def test_core_tools_keep_their_sdk_definition() -> None:
    seen: list[Any] = []

    @function_tool
    def lookup_order(order_id: str) -> str:
        """Look up an order."""
        return f"order {order_id}"

    reg = SkillRegistry(
        [Skill("orders", "Orders.", "Be exact.", tools=["lookup_order"])], tools=core_tools([lookup_order])
    )
    model = scripted_model(script(load("orders"), call("lookup_order", order_id="A-1"), say("ok")))
    agent = with_skills(reg, Agent(name="a", model=model))
    session = reg.session()
    result = await Runner.run(agent, "where is A-1", context=session)
    outs = [i.output for i in result.new_items if getattr(i, "type", "") == "tool_call_output_item"]
    assert "order A-1" in outs
    declared = next(t for t in agent.tools if t.name == "lookup_order")
    assert declared.strict_json_schema is True
    assert seen == []
    with pytest.raises(TypeError):
        core_tools([object()])


async def test_run_options_turn_an_unloaded_tool_call_into_a_refusal_the_model_reads() -> None:
    RAN.clear()
    reg = support()
    model = scripted_model(script(call("issue_refund", order_id="A-1001", amount=5), load("refunds"), say("Loaded.")))
    agent = with_skills(reg, Agent(name="support", model=model))
    result = await Runner.run(agent, "Refund", context=reg.session(), run_config=run_options(reg))
    assert str(result.final_output) == "Loaded."
    assert RAN == []
    # the second request carries the refusal as the tool output
    sent: list[dict[str, Any]] = model.requests[1]["input"]
    items = [i for i in sent if i.get("type") == "function_call_output"]
    assert items
    assert "issue_refund is not available. Load the refunds skill first." in str(items[0]["output"])
    # errors for tools Context does not own keep the SDK message
    config = run_options(reg)
    fake = types.SimpleNamespace(kind="tool_not_found", tool_name="mystery", default_message="SDK message")
    assert config.tool_error_formatter(fake) == "SDK message"
    other = types.SimpleNamespace(kind="tool_exception", tool_name="issue_refund", default_message="boom")
    assert config.tool_error_formatter(other) == "boom"


async def test_run_history_items_replay_and_a_users_formatter_is_composed() -> None:
    reg = support()
    model = scripted_model(refund_script())
    agent = with_skills(reg, Agent(name="support", model=model))
    result = await Runner.run(agent, "Refund", context=reg.session())
    items = result.to_input_list()
    assert any(i.get("type") == "function_call" and i.get("call_id") for i in items)
    assert any(i.get("type") == "function_call_output" for i in items)
    assert reg.session(messages=items).loaded_names == ["refunds"]  # the load survives a rebuild from run history
    assert reg.session(messages=items[:2]).loaded_names == []  # a call without its output did not happen

    seen: list[str] = []

    def mine(args: Any) -> str:
        seen.append(args.kind)
        return f"custom: {args.default_message}"

    config = run_options(reg, tool_error_formatter=mine)
    own = types.SimpleNamespace(kind="tool_exception", tool_name="issue_refund", default_message="boom")
    assert config.tool_error_formatter(own) == "custom: boom"
    assert seen == ["tool_exception"]
    unknown = types.SimpleNamespace(kind="tool_not_found", tool_name="mystery", default_message="nope")
    assert config.tool_error_formatter(unknown) == "custom: nope"
    registry_tool = types.SimpleNamespace(kind="tool_not_found", tool_name="issue_refund", default_message="x")
    assert config.tool_error_formatter(registry_tool) == "issue_refund is not available. Load the refunds skill first."
    assert seen == ["tool_exception", "tool_not_found"]


def test_run_options_refuse_with_loadable_skills_and_hide_hidden_tools() -> None:
    from viewportai.context.testing import fake_skills, fake_tool

    reg = fake_skills(
        {
            "public": {"description": "Public.", "tools": ["pub_tool"]},
            "ops": {"description": "Ops.", "tools": ["export_all"], "loading": "manual"},
            "admin": {"description": "Admin.", "tools": ["admin_wipe"]},
        },
        tools=[fake_tool(n) for n in ("pub_tool", "export_all", "admin_wipe")],
        allow=["public", "ops"],
    )

    def fmt(skills: Any, tool_name: str) -> Any:
        args = types.SimpleNamespace(kind="tool_not_found", tool_name=tool_name, default_message="SDK: not found")
        return run_options(skills).tool_error_formatter(args)

    s = reg.session()
    assert fmt(s, "pub_tool") == "pub_tool is not available. Load the public skill first."
    assert fmt(s, "export_all") == "export_all cannot be used in this session."
    assert fmt(s, "admin_wipe") == "SDK: not found"
    assert fmt(s, "zzz") == "SDK: not found"
    assert fmt(reg.session(allow=["ops"]), "pub_tool") == "SDK: not found"
    assert fmt(reg, "admin_wipe") == "SDK: not found"
