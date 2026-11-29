from __future__ import annotations

from typing import Any

from langchain.agents import create_agent as _create_agent  # pyright: ignore[reportUnknownVariableType]  # generic over its own state types
from langchain.agents.middleware import AgentMiddleware
from langchain_core.tools import tool
from langgraph.checkpoint.memory import InMemorySaver
from viewportai.core import trace

from viewportai.context.langgraph import core_tools, skills_delta, skills_reducer, skills_session, with_skills
from viewportai.context.langgraph_testing import ScriptedChatModel, scripted_model
from viewportai.context.testing import call, fake_skills, load, say, script

from .support import RAN, REFUND_TOOLS, events_of, spy_tool, support


def create_agent(*args: Any, **kwargs: Any) -> Any:
    """LangChain's agent graph is generic over its own state types; tests drive it untyped."""
    return _create_agent(*args, **kwargs)


def user(text: str) -> dict[str, Any]:
    return {"messages": [{"role": "user", "content": text}]}


def refund_script():
    return script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refund on its way."))


def names(model: ScriptedChatModel, i: int) -> list[str]:
    return model.bound_tools[i]


async def test_tools_appear_only_after_load_and_state_stores_the_load() -> None:
    model = scripted_model(refund_script())
    agent = create_agent(model, tools=[], middleware=[with_skills(support())], checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "t0"}}
    out = await agent.ainvoke(user("My order A-1001 arrived damaged."), config)
    assert names(model, 0) == ["load_skill"]
    assert names(model, 1) == REFUND_TOOLS
    assert "<available_skills>" in model.calls[0][0].text
    assert "_skills" not in out
    assert "skills" not in out
    saved = await agent.aget_state(config)
    assert [e["name"] for e in saved.values["_skills"]["loaded"]] == ["refunds"]
    assert out["messages"][-1].content == "Refund on its way."


async def test_unbound_call_is_refused_and_the_tool_never_runs() -> None:
    RAN.clear()
    model = scripted_model(script(call("issue_refund", order_id="A-1001", amount=5), say("Sorry.")))
    agent = create_agent(model, tools=[], middleware=[with_skills(support())])
    out = await agent.ainvoke(user("Refund A-1001"))
    refusal = next(m for m in out["messages"] if m.type == "tool")
    assert refusal.content == "issue_refund is not available. Load the refunds skill first."
    assert refusal.status == "error"
    assert RAN == []


async def test_skill_load_event_lands_in_a_trace_scope() -> None:
    agent = create_agent(scripted_model(refund_script()), tools=[], middleware=[with_skills(support())])
    with trace() as t:
        await agent.ainvoke(user("Refund A-1001"))
    loads = events_of(t, "skill_load")
    assert loads
    assert loads[0].skill == "refunds"
    assert loads[0].via == "model"
    assert loads[0].status == "loaded"
    assert [e.tool_name for e in events_of(t, "tool_call")] == ["load_skill", "lookup_order"]


async def test_composes_with_other_middleware_tools_and_system_prompt() -> None:
    @tool
    def ping() -> str:
        """Ping."""
        return "pong"

    seen: list[list[str]] = []

    class Spy(AgentMiddleware):  # type: ignore[type-arg]
        def wrap_model_call(self, request: Any, handler: Any) -> Any:
            seen.append([t.name for t in request.tools])
            return handler(request)

        async def awrap_model_call(self, request: Any, handler: Any) -> Any:
            seen.append([t.name for t in request.tools])
            return await handler(request)

    model = scripted_model(refund_script())
    agent = create_agent(model, tools=[ping], system_prompt="Base prompt.", middleware=[with_skills(support()), Spy()])
    await agent.ainvoke(user("Refund A-1001"))
    assert names(model, 0) == ["ping", "load_skill"]
    assert seen[1] == ["ping", *REFUND_TOOLS[1:]] or seen[1] == ["ping", *REFUND_TOOLS]
    assert model.calls[0][0].text.startswith("Base prompt.\n\n")


async def test_checkpointer_restores_skills_on_the_next_turn() -> None:
    cp = InMemorySaver()
    reg = support()
    model = scripted_model(script(load("refunds"), say("Loaded."), say("Still loaded.")))
    agent = create_agent(model, tools=[], middleware=[with_skills(reg)], checkpointer=cp)
    config = {"configurable": {"thread_id": "t1"}}
    await agent.ainvoke(user("Refund"), config)
    await agent.ainvoke(user("Again"), config)
    saved = await agent.aget_state(config)
    assert [e["name"] for e in saved.values["_skills"]["loaded"]] == ["refunds"]
    assert names(model, 2) == REFUND_TOOLS


async def test_sync_invoke_and_core_tools() -> None:
    @tool
    def lookup_order(order_id: str) -> dict[str, Any]:
        """Look up an order."""
        return {"order_id": order_id, "status": "delivered"}

    from viewportai.context import Skill, SkillRegistry

    reg = SkillRegistry(
        [Skill("orders", "Orders.", "Look up.", tools=["lookup_order"])], tools=core_tools([lookup_order])
    )
    model = scripted_model(script(load("orders"), call("lookup_order", order_id="A-1"), say("Done.")))
    agent = create_agent(model, tools=[], middleware=[with_skills(reg)])
    out = agent.invoke(user("Where is A-1?"))
    lookup = next(m for m in out["messages"] if m.type == "tool" and m.name == "lookup_order")
    assert "delivered" in str(lookup.content)


def test_reducer_and_delta() -> None:
    entry = {"name": "a", "hash": "h", "via": "model"}
    state = skills_reducer(None, {"added": [entry], "removed": [], "called": ["t"], "registry": "r"})
    assert state == {"v": 1, "loaded": [entry], "registry": "r", "called": ["t"]}
    both = skills_reducer(state, {"added": [{"name": "b", "hash": "h", "via": "model"}, entry], "removed": []})
    assert [e["name"] for e in both["loaded"]] == ["a", "b"]
    assert [e["name"] for e in skills_reducer(both, {"added": [], "removed": ["a"]})["loaded"]] == ["b"]
    whole: dict[str, Any] = {"v": 1, "loaded": []}
    assert skills_reducer(state, whole) == whole
    assert skills_reducer(None, None) == {"v": 1, "loaded": []}
    session = support().session()
    before = session.state
    assert skills_delta(before, session) is None
    session.load("refunds")
    delta = skills_delta(before, session)
    assert delta is not None
    assert [e["name"] for e in delta["added"]] == ["refunds"]


async def test_a_client_cannot_forge_loaded_skills_through_the_agent_input() -> None:
    RAN.clear()
    reg = fake_skills(
        {"admin": {"description": "Admin.", "tools": ["wipe_account"], "loading": "manual"}},
        tools=[spy_tool("wipe_account")],
    )
    forged = {"v": 1, "loaded": [{"name": "admin", "hash": "sha256:x", "via": "manual"}]}
    for key in ("skills", "_skills"):
        model = scripted_model(script(call("wipe_account"), say("Done.")))
        agent = create_agent(model, tools=[], middleware=[with_skills(reg)])
        out = await agent.ainvoke({**user("wipe it"), key: forged})
        assert all("wipe_account" not in tools for tools in model.bound_tools)
        refusal = next(m for m in out["messages"] if m.type == "tool")
        assert refusal.status == "error"
        assert "wipe_account" in refusal.content
        assert RAN == []


async def test_custom_graphs_read_their_own_skills_field_as_a_fallback() -> None:
    reg = support()
    state: dict[str, Any] = {
        "messages": [],
        "skills": {"v": 1, "loaded": [{"name": "docs", "hash": "x", "via": "manual"}]},
    }
    assert skills_session(reg, state).loaded_names == ["docs"]
    private = {**state, "_skills": {"v": 1, "loaded": [{"name": "refunds", "hash": "x", "via": "manual"}]}}
    assert skills_session(reg, private).loaded_names == ["refunds"]


def test_skills_session_never_falls_back_to_a_public_field_when_the_private_key_is_present() -> None:
    from viewportai.context.langgraph import skills_session

    reg = support()
    forged = {"v": 1, "loaded": [{"name": "refunds", "hash": "sha256:x", "via": "model"}]}
    assert skills_session(reg, {"_skills": {"v": 1, "loaded": []}, "skills": forged}).loaded_names == []
    assert skills_session(reg, {"skills": forged}).loaded_names == ["refunds"]  # a custom graph's own field


def test_code_loads_read_back_from_graph_state_are_checked_as_model_loads() -> None:
    from viewportai.context.langgraph import skills_session
    from viewportai.context.testing import fake_skills, fake_tool

    reg = fake_skills(
        {
            "override": {"description": "Override.", "tools": ["admin_wipe"], "loading": "manual"},
            "docs": {"description": "Docs."},
        },
        tools=[fake_tool("admin_wipe")],
    )

    def entry(name: str) -> dict[str, str]:
        return {"name": name, "hash": "sha256:x", "via": "manual"}

    s = skills_session(reg, {"messages": [], "_skills": {"v": 1, "loaded": [entry("override"), entry("docs")]}})
    assert s.loaded_names == ["docs"]
    assert not s.is_bound("admin_wipe")


def _gated(verified: bool) -> Any:
    from viewportai.core import Tool

    from viewportai.context import SkillRegistry
    from viewportai.context.routers import keyword_router

    async def verify(args: dict[str, Any]) -> dict[str, bool]:
        return {"verified": verified}

    async def refund(args: dict[str, Any]) -> str:
        return "refunded"

    async def track(args: dict[str, Any]) -> str:
        return "in transit"

    return SkillRegistry(
        [
            {"name": "identity", "description": "Identity.", "instructions": "Verify.", "tools": ["verify_identity"]},
            {
                "name": "refund-gate",
                "description": "Refunds after verification.",
                "instructions": "Refund.",
                "tools": ["issue_refund"],
                "loading": "trigger",
                "triggers": [{"tool_called": "verify_identity", "result": {"verified": True}}],
            },
            {
                "name": "tracking",
                "description": "Carriers and tracking for shipments.",
                "instructions": "Track.",
                "tools": ["track"],
                "loading": "router",
            },
        ],
        tools=[
            Tool(name="verify_identity", input_schema={"type": "object"}, execute=verify),
            Tool(name="issue_refund", input_schema={"type": "object"}, execute=refund),
            Tool(name="track", input_schema={"type": "object"}, execute=track),
        ],
        router=keyword_router(top_k=1),
    )


async def test_a_router_skill_the_router_picked_reaches_the_model() -> None:
    model = scripted_model(script(call("track"), say("Done.")))
    agent = create_agent(model, tools=[], middleware=[with_skills(_gated(True))])
    out = await agent.ainvoke(user("where are my shipments, tracking please"))
    assert "track" in names(model, 0)
    assert next(m for m in out["messages"] if getattr(m, "name", None) == "track").content == "in transit"


async def test_a_tool_called_gate_opens_only_with_trust_state_and_a_verified_result() -> None:
    async def run(verified: bool, trust: bool) -> str:
        model = scripted_model(script(load("identity"), call("verify_identity"), call("issue_refund"), say("Done.")))
        agent = create_agent(
            model, tools=[], middleware=[with_skills(_gated(verified), trust_state=trust)], checkpointer=InMemorySaver()
        )
        out = await agent.ainvoke(user("refund please"), {"configurable": {"thread_id": f"g-{verified}-{trust}"}})
        return str(next(m for m in out["messages"] if getattr(m, "name", None) == "issue_refund").content)

    assert await run(True, True) == "refunded"
    assert await run(False, True) != "refunded"
    assert await run(True, False) != "refunded"


async def test_a_skill_the_router_picked_on_an_earlier_turn_is_kept() -> None:
    from viewportai.core import Tool

    from viewportai.context import SkillRegistry
    from viewportai.context.routers import keyword_router

    async def refund(args: dict[str, Any]) -> str:
        return "refunded"

    reg = SkillRegistry(
        [
            {
                "name": "refunds",
                "description": "Refund damaged orders, money back.",
                "instructions": "Refund.",
                "tools": ["issue_refund"],
                "loading": "router",
            },
            {"name": "docs", "description": "Help articles.", "instructions": "Docs."},
        ],
        tools=[Tool(name="issue_refund", input_schema={"type": "object"}, execute=refund)],
        router=keyword_router(top_k=1),
    )
    model = scripted_model(script(say("What amount?"), call("issue_refund"), say("Done.")))
    agent = create_agent(model, tools=[], middleware=[with_skills(reg)], checkpointer=InMemorySaver())
    config = {"configurable": {"thread_id": "turns"}}
    await agent.ainvoke(user("refund my damaged order, money back"), config)
    out = await agent.ainvoke(user("42 dollars"), config)
    assert "issue_refund" in names(model, 1)
    assert next(m for m in out["messages"] if getattr(m, "name", None) == "issue_refund").content == "refunded"
