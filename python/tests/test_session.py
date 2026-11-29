from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest
from viewportai.core import SpecError, Tool, ToolContext, trace, wrap_tool

from helpers import support_skills
from viewportai.context import (
    ContextError,
    Skill,
    SkillNotFound,
    SkillRegistry,
    ToolNotLoaded,
    keyword_router,
)
from viewportai.context.testing import fake_skills, word_counter


async def test_model_load_binds_tools_and_refuses_unbound() -> None:
    session = support_skills().session()
    assert session.prompt("hi").tool_names == ["load_skill"]
    refused = await session.call("search_docs", query="x")
    assert refused.refused
    assert "Load the docs skill first" in refused.content
    assert refused.error is not None
    assert refused.error.type == "context.tool_not_loaded"
    r = await session.call("load_skill", name="refunds")
    assert r.ok
    assert r.load is not None
    assert r.load.also_loaded == ["orders"]
    assert r.load.tools == ["lookup_order", "issue_refund"]
    assert '<skill_content name="orders">' in r.content
    assert "Tools now available" in r.content
    assert session.prompt().tool_names == ["load_skill", "lookup_order", "issue_refund"]
    ok = await session.call("lookup_order", order_id="A-1001")
    assert ok.ok
    assert "delivered" in ok.content
    assert ok.value["status"] == "delivered"
    assert (await session.call("load_skill", name="refunds")).load is not None
    again = await session.call("load_skill", name="refunds")
    assert again.load is not None
    assert again.load.status == "already_loaded"
    assert session.loaded == ["voice", "orders", "refunds"]
    assert "refunds" in session
    assert "nope" not in session
    assert session.has("voice")
    assert [str(x) for x in session.loaded] == ["voice", "orders", "refunds"]
    assert session.loaded[0] != session.loaded[1]
    assert session.loaded[1] == session.loaded[1]
    assert "orders" in repr(session.loaded[1])
    assert hash(session.loaded[1]) == hash("orders")
    assert session.loaded[1] != 5


async def test_call_edge_cases() -> None:
    session = support_skills().session()
    unknown = await session.call("lookup_ordr")
    assert not unknown.ok
    assert unknown.error is not None
    assert unknown.error.type == "context.tool_unknown"
    hint = await session.call("load_skil", name="x")
    assert "Did you mean" in hint.content
    bad = await session.call("load_skill")
    assert bad.error is not None
    assert bad.error.type == "context.args_invalid"
    nf = await session.call("load_skill", name="ordrs")
    assert nf.load is not None
    assert nf.load.status == "not_found"
    assert 'Did you mean "orders"' in nf.content
    manual = await session.call("load_skill", name="admin")
    assert manual.load is not None
    assert manual.load.status == "not_allowed"
    static = await session.call("load_skill", name="voice")
    assert static.load is not None
    assert static.load.status == "already_loaded"
    assert static.ok
    await session.call("load_skill", name="orders")
    failing = await session.call("lookup_order")  # missing required argument
    assert not failing.ok
    assert not failing.refused
    assert failing.content.startswith("Error:")


async def test_unload_and_errors() -> None:
    events: list[Any] = []
    session = support_skills(on_event=events.append).session()
    await session.call("load_skill", name="refunds")
    with pytest.raises(ContextError) as req:
        session.unload("orders")
    assert req.value.code == "context.skill_required_by"
    with pytest.raises(ContextError) as stat:
        session.unload("voice")
    assert stat.value.code == "context.unload_static"
    with pytest.raises(SkillNotFound):
        session.unload("ghost")
    assert session.unload("docs") is False
    assert session.unload("refunds") is True
    assert session.loaded == ["voice"]
    reasons = [(e["skill"], e["reason"]) for e in events if e["type"] == "skill_unload"]
    assert reasons == [("refunds", "manual"), ("orders", "dependency")]


def test_code_load_is_manual_session_tier() -> None:
    session = support_skills().session()
    assert session.load("docs").status == "loaded"
    assert session.load("admin").status == "loaded"
    assert session.loaded[-1].via == "manual"
    assert session.loaded[-1].tier == "session"
    with pytest.raises(SkillNotFound):
        session.load("ghost")
    p = session.prompt()
    assert "skill:docs" in [s.id for s in p.sections]
    assert '<skill name="docs">' in p.system


def test_state_roundtrip_and_stale() -> None:
    r = support_skills()
    s = r.session()
    s.load("refunds")
    state = s.state
    assert state["v"] == 1
    assert [e["name"] for e in state["loaded"]] == ["orders", "refunds"]
    resumed = r.session(state=state)
    assert resumed.loaded == ["voice", "orders", "refunds"]
    assert resumed.stale == []
    changed = SkillRegistry(
        [Skill("voice", "V.", loading="always"), Skill("refunds", "Changed description.", "New body.")],
        tools=[],
    )
    again = changed.session(state=state)
    assert again.missing == ["orders"]
    assert again.loaded == ["voice", "refunds"]
    assert again.stale == ["refunds"]
    with pytest.raises(SpecError) as bad:
        r.session(state={"v": 2, "loaded": []})
    assert bad.value.code == "context.state_invalid"
    called = r.session(state={"v": 1, "loaded": [], "called": ["issue_refund"]})
    assert called.state.get("called") == ["issue_refund"]


async def test_tool_called_trigger_and_input_trigger() -> None:
    skills = [
        Skill("orders", "Orders.", "Order help.", tools=["lookup_order"]),
        Skill("esc", "Escalate.", "Offer a human.", loading="trigger", triggers=[{"tool_called": "lookup_order"}]),
        Skill("ship", "Shipping.", "Carrier.", loading="trigger", triggers=[{"input": {"regex": r"\b[A-Z]-\d{4}\b"}}]),
    ]
    from helpers import lookup_order

    r = SkillRegistry(skills, tools=[lookup_order])
    s = r.session()
    p = s.prompt("Where is A-1001?")
    assert "ship" in s
    assert "skill:ship" in [x.id for x in p.sections]
    s.prompt("Where is A-1001?")  # the same input applies once
    await s.call("load_skill", name="orders")
    s.next_step()
    await s.call("lookup_order", order_id="A-1")
    assert "esc" in s
    assert s.loaded[-1].via == "trigger"
    # replay from the transcript triggers the same way, silently
    events: list[Any] = []
    r2 = SkillRegistry(skills, tools=[lookup_order], on_event=events.append)
    history: list[Any] = [
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "1", "name": "load_skill", "input": {"name": "orders"}}],
        },
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "1", "content": "ok"}]},
        {"role": "assistant", "content": [{"type": "tool_use", "id": "2", "name": "lookup_order", "input": {}}]},
    ]
    r2.session(messages=history)
    assert events == []


def test_router_sync_and_async() -> None:
    r = fake_skills(
        {
            "billing": {"description": "Explain invoices and billing questions."},
            "refunds": {"description": "Issue refunds for damaged orders."},
        },
        router=keyword_router(top_k=1),
    )
    s = r.session()
    s.prompt("I want a refund for a damaged order")
    assert s.loaded == ["refunds"]
    assert s.loaded[0].via == "router"

    class Later:
        name = "later"

        async def route(self, input: str, candidates: Any) -> list[str]:
            return ["billing"]

    a = fake_skills({"billing": {"description": "B."}}, router=Later())
    s2 = a.session()
    with pytest.raises(ContextError) as info:
        s2.prompt("anything")
    assert info.value.code == "context.router_async"
    asyncio.run(s2.prepare("anything"))  # the failed prompt already consumed this input
    assert s2.loaded == []
    asyncio.run(s2.prepare("something else"))
    assert s2.loaded == ["billing"]
    asyncio.run(s2.prepare("something else"))  # idempotent per input
    assert s2.prompt("something else").tool_names


async def test_search_mode_and_resources(tmp_path: Any) -> None:
    from viewportai.context import load_skills
    from viewportai.context.testing import skills_dir

    root = skills_dir(
        {
            "alpha": {
                "description": "Handle widgets.",
                "files": {"references/a.md": "paragraph one\n\n" + "word " * 400},
            },
            "beta": {"description": "Handle gadgets."},
        },
        tmp_path,
    )
    r = load_skills(
        root,
        config=False,
        env={},
        catalog_limit=1,
        resources=True,
        budget={"input_tokens": 5000, "sections": {"resources": 40}},
    )
    s = r.session()
    assert s.search_mode
    assert [b["name"] for b in s.builtin_schemas] == [
        "load_skill",
        "search_skills",
        "read_skill_resource",
    ]
    found = await s.call("search_skills", query="gadgets")
    assert found.content.startswith("beta:")
    assert found.value == ["beta"]
    assert (await s.call("search_skills", query="zzz")).content.startswith("No skills match")
    assert (await s.call("search_skills")).ok
    await s.call("load_skill", name="alpha")
    ok = await s.call("read_skill_resource", skill="alpha", path="references/a.md")
    assert ok.ok
    assert "[truncated" in ok.content
    assert (await s.call("read_skill_resource", skill="beta", path="x")).error is not None
    assert (await s.call("read_skill_resource", skill="alpha", path="../x")).error is not None
    missing = await s.call("read_skill_resource", skill="alpha", path="nope.md")
    assert missing.error is not None
    assert missing.error.type == "context.resource_unknown"
    assert (await s.call("read_skill_resource")).error is not None


async def test_budget_reject_and_evict() -> None:
    spec = {
        "a": {"description": "A.", "body": "one two three four five six seven eight nine ten"},
        "b": {"description": "B.", "body": "one two three four five six seven eight nine ten"},
    }
    tight: dict[str, Any] = {"budget": 60, "counter": word_counter()}
    r = fake_skills(spec, **tight)
    s = r.session()
    first = s.load("a")
    assert first.status == "loaded"
    second = s.load("b")
    assert second.status == "over_budget"
    assert "Unload a" in (second.message or "")
    # Evicting a model-loaded skill frees only its tool schemas: its instructions are already in the transcript and
    # stay counted. These skills bind no tools, so evicting a frees nothing and the load is refused.
    ev = fake_skills(spec, on_over_budget="evict", **tight).session()
    await ev.call("load_skill", name="a")
    out = await ev.call("load_skill", name="b")
    assert out.load is not None
    assert out.load.status == "over_budget"
    assert out.content.endswith("Nothing more can be unloaded to make room. Continue without it.")
    assert ev.loaded == ["a"]
    # A code load sits in the session tier, so unloading it frees its instructions.
    code = fake_skills(spec, **tight).session()
    code.load("a")
    assert code.unload("a")
    assert code.load("b").status == "loaded"
    keep = fake_skills(spec, on_over_budget="evict", required=["a"], **tight).session()
    await keep.call("load_skill", name="a")
    blocked = await keep.call("load_skill", name="b")
    assert blocked.load is not None
    assert blocked.load.status == "over_budget"
    assert blocked.content == blocked.load.message
    assert not blocked.ok


async def test_guard_composes_and_records() -> None:
    session = support_skills().session()
    from helpers import lookup_order

    guarded = wrap_tool(lookup_order, session.guard)
    assert wrap_tool(guarded, session.guard) is not None
    plain: Tool[Any] = Tool(name="outsider", input_schema={"type": "object"}, execute=lambda args: 1)
    assert session.guard(plain) is plain
    with trace() as t:
        with pytest.raises(ToolNotLoaded) as info:
            await guarded.execute({"order_id": "A"})
        session.load("orders")
        assert (await guarded.execute({"order_id": "A"}))["status"] == "delivered"
    assert info.value.skills == ["orders"]
    calls: list[Any] = [e for e in t.events if e.type == "tool_call"]
    assert len(calls) == 2
    assert calls[0].error is not None
    assert calls[1].error is None


async def test_parallel_calls_apply_in_order() -> None:
    session = support_skills().session()
    results = await asyncio.gather(
        session.call("load_skill", name="orders"),
        session.call("load_skill", name="docs"),
        session.call("lookup_order", order_id="A"),
    )
    # the third call is the same model step as the loads that bound its tool: refused until the next step
    assert [r.ok for r in results] == [True, True, False]
    assert results[2].refused
    assert "loaded in this same step" in results[2].content
    assert session.loaded == ["voice", "orders", "docs"]


def test_threads_share_one_session_safely() -> None:
    r = fake_skills({f"s{i}": {"description": f"Skill {i}."} for i in range(20)})
    s = r.session()
    errors: list[BaseException] = []

    def work(i: int) -> None:
        try:
            s.load(f"s{i}")
            s.prompt(f"input {i}")
            _ = s.state
        except BaseException as err:
            errors.append(err)

    threads = [threading.Thread(target=work, args=(i,)) for i in range(20)]
    for t in threads:
        t.start()
    for t in threads:
        t.join()
    assert not errors
    assert sorted(s.loaded_names) == sorted(f"s{i}" for i in range(20))


def test_events_reach_sink_and_listener() -> None:
    seen: list[Any] = []
    sunk: list[Any] = []
    r = support_skills(sink=sunk.append, on_event=seen.append)
    s = r.session()
    s.load("refunds")
    s.prompt("hello")
    assert [e["type"] for e in seen] == ["skill_load", "skill_load", "context_assembly"]
    assert [e.type for e in sunk] == ["skill_load", "skill_load", "context_assembly"]
    assert seen[0]["via"] == "requires"
    assert seen[1]["via"] == "manual"

    def boom(_e: Any) -> None:
        raise RuntimeError("listener failed")

    bad = support_skills(on_event=boom).session()
    with pytest.raises(RuntimeError, match="listener failed"):
        bad.load("docs")
    assert "docs" in bad  # the state change happened before the failure


async def test_session_overrides_and_allow_list() -> None:
    r = support_skills()
    s = r.session(allow=["docs"], tool_name="activate_skill", budget=5000)
    assert [x.name for x in s.loadable] == ["docs"]
    # Outside the grant looks unknown to the model.
    assert (await s.call("activate_skill", name="orders")).load.status == "not_found"  # type: ignore[union-attr]
    blocked = await r.session(allow=["orders"]).call("load_skill", name="refunds")
    assert blocked.load is not None
    assert blocked.load.status == "not_found"
    assert blocked.content == 'No skill named "refunds".'
    plain = Tool(name="x", input_schema={"type": "object"}, execute=lambda args, ctx: ToolContext)
    assert plain.name == "x"


def test_sync_from_messages_dedupes_by_id() -> None:
    r = support_skills()
    messages = [
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "t1", "name": "load_skill", "input": {"name": "docs"}}],
        },
        {
            "role": "assistant",
            "tool_calls": [{"id": "t2", "function": {"name": "load_skill", "arguments": '{"name": "orders"}'}}],
        },
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "ok"}]},
        {"role": "tool", "tool_call_id": "t2", "content": "ok"},
    ]
    s = r.session(messages=messages)
    assert s.loaded == ["voice", "docs", "orders"]
    assert s.sync(messages).loaded_names == ["voice", "docs", "orders"]


async def test_over_budget_messages_never_ask_the_model_to_unload() -> None:
    from viewportai.context.testing import fake_tool

    def reg(mode: str | None) -> Any:
        # Word counter: 43 tokens empty, 59 with docs, 64 with refunds alone, 80 with both.
        kwargs: dict[str, Any] = {"budget": 70, "counter": word_counter()}
        if mode is not None:
            kwargs["on_over_budget"] = mode
        return fake_skills(
            {
                "docs": {"description": "Docs.", "tools": ["search"], "body": "word " * 10},
                "refunds": {"description": "Refunds.", "tools": ["refund"], "body": "word " * 15},
            },
            tools=[fake_tool("search"), fake_tool("refund")],
            **kwargs,
        )

    evicting = reg(None).session()  # the default evicts model loads, but docs' instructions stay in the transcript
    await evicting.call("load_skill", name="docs")
    loaded = await evicting.call("load_skill", name="refunds")
    assert loaded.load is not None
    assert loaded.load.status == "over_budget"
    assert loaded.content.endswith("Nothing more can be unloaded to make room. Continue without it.")

    strict = reg("reject").session()
    await strict.call("load_skill", name="docs")
    refused = await strict.call("load_skill", name="refunds")
    assert refused.load is not None
    assert refused.load.status == "over_budget"
    assert refused.content.endswith("Continue with the skills already loaded.")
    assert "nload" not in refused.content

    code = reg("reject").session()
    code.load("docs")
    assert code.load("refunds").message is not None
    assert "Unload docs" in (code.load("refunds").message or "")
