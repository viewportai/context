"""Frameworks introspect what adapters hand them: LangChain builds schemas from signatures, LangGraph reads the state
schema's type hints, and Python 3.14 evaluates annotations lazily. Every callable and schema an adapter gives a
framework must survive ``typing.get_type_hints`` and ``inspect.signature(eval_str=True)``: a name imported only under
TYPE_CHECKING would raise ``NameError`` there (the bug HITL hit on 3.14)."""

from __future__ import annotations

import inspect
import typing
from typing import Any, cast

from .support import support


def _check(obj: Any, what: str) -> None:
    try:
        typing.get_type_hints(obj, include_extras=True)
        if not inspect.isclass(obj):
            inspect.signature(obj, eval_str=True)
    except Exception as err:  # pragma: no cover - the failure message is the point
        raise AssertionError(f"{what}: annotations do not resolve at runtime: {err!r}") from err


def test_langgraph_middleware_tools_reducer_and_state_schema_resolve() -> None:
    from viewportai.context.langgraph import SkillsState, skills_reducer, with_skills

    mw = with_skills(support())
    hooks = (
        "before_agent",
        "abefore_agent",
        "wrap_model_call",
        "awrap_model_call",
        "wrap_tool_call",
        "awrap_tool_call",
    )
    for name in hooks:
        _check(getattr(mw, name), f"SkillsMiddleware.{name}")
    for tool in mw.tools:
        for attr in ("func", "coroutine"):
            fn = getattr(tool, attr, None)
            if callable(fn):
                _check(fn, f"langgraph tool {tool.name}.{attr}")
    _check(skills_reducer, "skills_reducer")
    _check(SkillsState, "SkillsState")
    _check(mw.state_schema, "SkillsMiddleware.state_schema")


def test_openai_agents_tools_and_instructions_resolve() -> None:
    from agents import Agent

    from viewportai.context.openai_agents import run_options, with_skills

    reg = support()
    agent = with_skills(reg, Agent(name="support", instructions="Base."))
    for tool in agent.tools:
        _check(tool.on_invoke_tool, f"openai-agents tool {tool.name}.on_invoke_tool")
        if callable(tool.is_enabled):
            _check(tool.is_enabled, f"openai-agents tool {tool.name}.is_enabled")
    assert callable(agent.instructions)
    _check(agent.instructions, "openai-agents instructions")
    formatter = run_options(reg).tool_error_formatter
    assert formatter is not None
    _check(formatter, "run_options tool_error_formatter")


def test_claude_agent_sdk_hooks_and_handlers_resolve() -> None:
    # _mcp_tool builds exactly the handlers the adapter registers on its in-process MCP servers.
    from viewportai.context.claude_agent_sdk import (
        _mcp_tool,  # pyright: ignore[reportPrivateUsage]
        with_skills,
    )

    reg = support()
    ctx = with_skills(reg)
    hooks: dict[str, list[Any]] = dict(ctx.options.get("hooks") or {})
    for event, matchers in hooks.items():
        for m in matchers:
            for hook in cast("list[Any]", m.hooks):
                _check(hook, f"claude-agent-sdk {event} hook")
    for tool in ctx.session.tools:
        _check(_mcp_tool(tool, ctx.session, lambda: None).handler, f"claude-agent-sdk tool {tool.name}.handler")


def test_pydantic_ai_toolset_resolves() -> None:
    from viewportai.context.pydantic_ai import with_skills

    toolset = with_skills(support())
    for name in ("get_tools", "get_instructions", "call_tool"):
        _check(getattr(toolset, name), f"SkillsToolset.{name}")
