from __future__ import annotations

from typing import Any

import pytest
from claude_agent_sdk import ClaudeAgentOptions
from viewportai.core import trace

from viewportai.context.claude_agent_sdk import with_skills

from .support import RAN, events_of, support


class FakeClient:
    def __init__(self) -> None:
        self.toggles: list[tuple[str, bool]] = []

    async def toggle_mcp_server(self, name: str, enabled: bool) -> None:
        self.toggles.append((name, enabled))


def handler(ctx: Any, server: str, tool: str) -> Any:
    return next(t for t in ctx.tools[server] if t.name == tool).handler


def text(result: dict[str, Any]) -> str:
    return result["content"][0]["text"]


async def test_tools_enable_only_after_load_skill() -> None:
    ctx = with_skills(support())
    client = ctx.attach(FakeClient())
    await ctx.settled()
    assert client.toggles == [("skill-docs", False), ("skill-refunds", False)]
    assert set(ctx.options["mcp_servers"]) == {"skills", "skill-docs", "skill-refunds"}
    loaded = await handler(ctx, "skills", "load_skill")({"name": "refunds"})
    assert "<skill_content" in text(loaded)
    assert "is_error" not in loaded
    await ctx.settled()
    assert client.toggles[-1] == ("skill-refunds", True)
    assert ctx.session.has("refunds")
    ok = await handler(ctx, "skill-refunds", "lookup_order")({"order_id": "A-1"})
    assert "delivered" in text(ok)
    await ctx.refresh()
    ctx.session.load("docs")
    await ctx.refresh()
    assert client.toggles[-1] == ("skill-docs", True)


async def test_unbound_call_is_refused_by_the_guard_and_the_hook() -> None:
    RAN.clear()
    ctx = with_skills(support())
    refused = await handler(ctx, "skill-refunds", "issue_refund")({"order_id": "A-1", "amount": 5})
    assert refused["is_error"] is True
    assert text(refused) == "issue_refund is not available. Load the refunds skill first."
    assert RAN == []
    hook = ctx.options["hooks"]["PreToolUse"][-1].hooks[0]
    denied = await hook({"hook_event_name": "PreToolUse", "tool_name": "mcp__skill-refunds__issue_refund"}, "t", None)
    assert denied["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert "Load the refunds skill first" in denied["hookSpecificOutput"]["permissionDecisionReason"]
    assert await hook({"hook_event_name": "PreToolUse", "tool_name": "mcp__other__thing"}, "t", None) == {}
    assert await hook({"hook_event_name": "PostToolUse", "tool_name": "mcp__skill-refunds__x"}, "t", None) == {}
    ctx.session.load("refunds")
    assert (
        await hook({"hook_event_name": "PreToolUse", "tool_name": "mcp__skill-refunds__issue_refund"}, "t", None) == {}
    )


async def test_skill_load_event_lands_in_a_trace_scope() -> None:
    ctx = with_skills(support())
    with trace() as t:
        await handler(ctx, "skills", "load_skill")({"name": "refunds"})
    loads = events_of(t, "skill_load")
    assert loads
    assert loads[0].skill == "refunds"
    assert loads[0].via == "model"


async def test_options_compose_and_resume() -> None:
    reg = support()
    user_hook = object()
    ctx = with_skills(reg, system_prompt="Mine.", hooks={"PreToolUse": [user_hook], "Stop": []})
    assert ctx.options["system_prompt"].startswith("Mine.\n\n")
    assert ctx.options["hooks"]["PreToolUse"][0] is user_hook
    assert "Stop" in ctx.options["hooks"]
    default = with_skills(reg).options["system_prompt"]
    assert default["preset"] == "claude_code"
    assert "<available_skills>" in default["append"]
    preset = with_skills(reg, system_prompt={"type": "preset", "preset": "claude_code", "append": "Extra."}).options[
        "system_prompt"
    ]
    assert preset["append"].startswith("Extra.\n\n")
    with pytest.raises(TypeError):
        with_skills(reg, system_prompt={"type": "file", "path": "x"})
    ClaudeAgentOptions(**with_skills(reg).options)  # the options spread into the real dataclass
    live = reg.session()
    live.load("docs")
    assert with_skills(reg, session=live).session is live
    resumed = with_skills(reg, session=live.state)
    assert resumed.session.has("docs")
    with pytest.raises(TypeError, match="collides"):
        with_skills(reg, server_name="skill-docs")


async def test_attach_before_a_loop_and_failed_toggles() -> None:
    class Failing(FakeClient):
        async def toggle_mcp_server(self, name: str, enabled: bool) -> None:
            raise RuntimeError("boom")

    ctx = with_skills(support())
    ctx.attach(Failing())
    await ctx.settled()
    assert await handler(ctx, "skills", "load_skill")({"name": "docs"})


async def test_any_live_session_is_accepted_even_with_option_overrides() -> None:
    reg = support()
    live = reg.session(budget=4000)  # per-session overrides make a configured copy of the registry
    live.load("docs")
    ctx = with_skills(reg, session=live)
    assert ctx.session is live
    assert ctx.session.has("docs")


async def test_servers_only_for_granted_skills_and_denials_never_name_a_hidden_one() -> None:
    from viewportai.context.testing import fake_skills, fake_tool

    reg = fake_skills(
        {
            "public": {"description": "Public.", "tools": ["pub_tool", "shared"]},
            "admin": {"description": "Admin.", "tools": ["admin_wipe", "shared"]},
        },
        tools=[fake_tool(n) for n in ("pub_tool", "shared", "admin_wipe")],
        allow=["public"],
    )
    ctx = with_skills(reg)
    assert list(ctx.servers) == ["public"]
    assert "skill-admin" not in ctx.options["mcp_servers"]
    hook = ctx.options["hooks"]["PreToolUse"][-1].hooks[0]
    denied = await hook({"hook_event_name": "PreToolUse", "tool_name": "mcp__skill-public__shared"}, "t", None)
    reason = denied["hookSpecificOutput"]["permissionDecisionReason"]
    assert reason == "shared is not available. Load the public skill first."


async def test_a_trigger_loaded_skill_gets_its_server_and_instructions() -> None:
    from viewportai.core import Tool

    from viewportai.context.testing import fake_skills

    async def verify(args: dict[str, Any]) -> dict[str, bool]:
        return {"verified": True}

    async def change(args: dict[str, Any]) -> str:
        return "changed"

    reg = fake_skills(
        {
            "verify": {"description": "Verify.", "tools": ["verify_identity"]},
            "account": {
                "description": "Account changes.",
                "body": "Only change the email after verification.",
                "tools": ["change_email"],
                "loading": "trigger",
                "triggers": [{"tool_called": "verify_identity", "result": {"verified": True}}],
            },
        },
        tools=[
            Tool(name="verify_identity", input_schema={"type": "object"}, execute=verify),
            Tool(name="change_email", input_schema={"type": "object"}, execute=change),
        ],
    )
    ctx = with_skills(reg)
    client = ctx.attach(FakeClient())
    ctx.session.load("verify")
    await ctx.refresh()
    r = await handler(ctx, "skill-verify", "verify_identity")({})
    assert '<skill_content name="account">' in text(r)
    assert "Only change the email after verification." in text(r)
    await ctx.settled()
    assert client.toggles[-1] == ("skill-account", True)


def test_ambient_tools_are_served_on_the_always_on_server() -> None:
    from viewportai.context.testing import fake_skills, fake_tool

    reg = fake_skills(
        {"a": {"description": "A.", "tools": ["t"]}},
        tools=[fake_tool("t"), fake_tool("get_time")],
        ambient=["get_time"],
    )
    ctx = with_skills(reg)
    assert "get_time" in [t.name for t in ctx.tools["skills"]]


def test_an_ambient_tool_a_skill_also_binds_is_served_from_the_start() -> None:
    from viewportai.context.testing import fake_skills, fake_tool

    reg = fake_skills(
        {"a": {"description": "A.", "tools": ["lookup_order"]}},
        tools=[fake_tool("lookup_order")],
        ambient=["lookup_order"],
    )
    assert "lookup_order" in [t.name for t in with_skills(reg).tools["skills"]]
