from __future__ import annotations

from typing import Any

import pytest

from helpers import support_skills
from viewportai.context import (
    ContextBudget,
    ContextBudgetExceeded,
    ContextError,
    ExtraSection,
    Prompt,
    Skill,
    SkillRegistry,
    anthropic_tool_result,
    register_renderer,
)
from viewportai.context.testing import fake_skills, word_counter


def test_repr_is_explain_and_budget_prints() -> None:
    p = support_skills(budget=8000).session().prompt("hi")
    assert repr(p) == str(p) == p.explain()
    assert p.explain().startswith("prompt (estimate)")
    assert str(p.budget) == f"{p.tokens:,} / 8,000 tokens (ok)"
    assert "deferred: 4" in p.explain()
    assert str(support_skills().session().prompt().budget).endswith("tokens (no budget)")
    assert p.budget.scope == "context"
    assert p.budget.remaining == 8000 - p.tokens


def test_prefix_stability_and_sharing() -> None:
    r = support_skills()
    s = r.session()
    a = s.prompt("hello")
    b = s.prompt("goodbye")
    assert a.shares_prefix_with(b)
    assert a.prefix.static == b.prefix.static
    s.load("docs")
    c = s.prompt("hello")
    assert a.shares_prefix_with(c)
    assert c.shares_prefix_with(a)
    other = r.configure(instructions="Different.").session().prompt()
    assert not a.shares_prefix_with(other)
    s2 = r.session()
    s2.load("orders")
    s2.load("docs")
    s3 = r.session()
    s3.load("docs")
    s3.load("orders")
    assert not s2.prompt().shares_prefix_with(s3.prompt())
    assert c.breakpoints == ["catalog", "skill:docs"]


def test_extras_in_every_form_and_collisions() -> None:
    s = support_skills().session()
    p = s.prompt("x", extra={"date": "2026-11-25  \r\nline2  "})
    assert p.system.endswith("2026-11-25\nline2")
    q = s.prompt(
        "x",
        extra=[ExtraSection("a", "one", priority=10), {"id": "b", "text": "two", "truncate": False, "priority": None}],
    )
    assert [x.id for x in q.sections if x.tier == "turn"] == ["a", "b"]
    assert [x.required for x in q.sections if x.tier == "turn"] == [False, True]
    with pytest.raises(ContextError) as info:
        s.prompt("x", extra={"catalog": "dup"})
    assert info.value.code == "context.section_duplicate"


def test_budget_fitting_truncates_then_drops_extras_and_degrades_catalog() -> None:
    long = "\n\n".join(f"Paragraph {i} " + "word " * 30 for i in range(30))
    r = fake_skills(
        {f"skill-{i}": {"description": f"Does thing {i}. Then more detail about it."} for i in range(6)},
        counter=word_counter(),
        budget={"input_tokens": 100, "sections": {"snippet": 50}},
    )
    s = r.session()
    p = s.prompt("hi", extra=[ExtraSection("snippet", long), ExtraSection("keep", "kept " * 10, truncate=False)])
    actions = {d.id: d.action for d in p.dropped}
    assert actions["snippet"] in ("truncated", "dropped")
    assert any(d.action in ("shortened", "name_only") for d in p.dropped)
    assert p.budget.sections["snippet"].ok or "snippet" not in [x.id for x in p.sections]
    event = p.to_event()
    assert event["dropped"] == [d.id for d in p.dropped]
    assert event["budget"] == {"input_tokens": 100, "sections": {"snippet": 50}}
    assert "saved" in p.explain()


def test_raise_for_budget() -> None:
    r = fake_skills({"a": {"description": "A.", "body": "word " * 100}}, counter=word_counter(), budget=20)
    s = r.session(always=["a"])
    p = s.prompt()
    assert not p.budget.ok
    assert str(p.budget).endswith("(over)")
    with pytest.raises(ContextBudgetExceeded) as info:
        p.raise_for_budget()
    assert info.value.limit == 20
    assert info.value.used == p.tokens
    assert info.value.code == "context.budget_exceeded"
    ok = fake_skills({"a": {"description": "A."}}, counter=word_counter(), budget=1000).session().prompt()
    assert ok.raise_for_budget() is ok
    capped = (
        fake_skills(
            {"a": {"description": "A.", "body": "word " * 30, "loading": "always"}},
            counter=word_counter(),
            budget=ContextBudget(sections={"skills": 5}),
        )
        .session()
        .prompt()
    )
    with pytest.raises(ContextBudgetExceeded) as sec:
        capped.raise_for_budget()
    assert "skills section is over its cap" in str(sec.value)
    both = (
        fake_skills(
            {"a": {"description": "A.", "body": "word " * 30, "loading": "always"}},
            counter=word_counter(),
            budget=ContextBudget(input_tokens=10, sections={"skills": 5}),
        )
        .session()
        .prompt()
    )
    with pytest.raises(ContextBudgetExceeded) as multi:
        both.raise_for_budget()
    assert "Also over in: skills" in str(multi.value)


def test_messages_scope_request_and_unserializable_messages() -> None:
    s = support_skills().session()
    p = s.prompt("hi", messages=[{"role": "user", "content": "earlier"}])
    assert p.budget.scope == "request"
    assert "messages" in [x.id for x in p.sections]

    class Odd:
        def __repr__(self) -> str:
            return "odd"

    q = s.prompt("hi", messages=[Odd()])
    assert q.budget.scope == "request"


def test_renderers_shapes() -> None:
    r = support_skills()
    s = r.session()
    s.load("docs")
    p = s.prompt("hello", messages=[{"role": "user", "content": "before"}])
    a = p.render("anthropic")
    assert [b["cache_control"] for b in a["system"] if "cache_control" in b]
    assert a["messages"][-1] == {"role": "user", "content": "hello"}
    assert len(a["messages"]) == 2
    assert any(t.get("defer_loading") for t in a["tools"])
    ab = p.render("anthropic", expose="bound", cache=False)
    assert not any("defer_loading" in t for t in ab["tools"])
    assert all("cache_control" not in b for b in ab["system"])
    o = p.render("openai", cache_key=True)
    assert len(o["prompt_cache_key"]) == 32
    assert "tool_choice" not in o
    assert o["input"][-1]["content"] == "hello"
    allowed = p.render("openai", expose="allowed")
    assert allowed["tool_choice"]["type"] == "allowed_tools"
    assert len(allowed["tools"]) > len(o["tools"])
    chat = p.render("openai", api="chat", expose="allowed")
    assert chat["messages"][0]["role"] == "system"
    assert chat["tool_choice"]["allowed_tools"]["mode"] == "auto"
    g = p.render("gemini")
    assert g["tools"][0]["functionDeclarations"]
    assert g["contents"][-1]["parts"] == [{"text": "hello"}]
    gen = p.render("generic")
    assert gen["breakpoints"] == p.breakpoints
    assert gen["deferred_tools"]
    bare = SkillRegistry([Skill("a", "A.")]).session().prompt()
    assert "messages" not in bare.render("generic")
    assert "contents" not in bare.render("gemini")
    assert bare.render("openai", api="chat")["messages"][0]["role"] == "system"
    assert bare.render("anthropic")["tools"][0]["name"] == "load_skill"
    empty = SkillRegistry([]).session().prompt()
    assert empty.render("gemini") == {}
    assert "tools" not in empty.render("gemini")


def test_provider_options_and_custom_renderers() -> None:
    from viewportai.core import Tool

    async def run(args: dict[str, Any]) -> None:
        return None

    t = Tool(
        name="t",
        description="T.",
        input_schema={"type": "object"},
        execute=run,
        provider_options={"anthropic": {"strict": True}, "openai": {"strict": True}, "gemini": {"x": 1}},
    )
    p = SkillRegistry([Skill("a", "A.", tools=["t"], loading="always")], tools=[t]).session().prompt()
    assert p.render("anthropic")["tools"][-1]["strict"] is True
    assert p.render("openai")["tools"][-1]["strict"] is True
    assert p.render("gemini")["tools"][0]["functionDeclarations"][-1]["x"] == 1

    def mine(pr: Prompt, **o: Any) -> dict[str, Any]:
        return {"system": pr.system, "options": o}

    register_renderer("mine", mine)
    assert p.render("mine", a=1)["options"] == {"a": 1}
    with pytest.raises(ContextError) as info:
        p.render("nope")
    assert info.value.code == "context.renderer_unknown"


async def test_anthropic_tool_result_blocks() -> None:
    s = support_skills().session()
    r = await s.call("load_skill", name="orders")
    block = anthropic_tool_result(r, "toolu_1")
    assert block["content"][-1] == {"type": "tool_reference", "tool_name": "lookup_order"}
    assert "is_error" not in block
    assert len(anthropic_tool_result(r, "t", expose="bound")["content"]) == 1
    bad = await s.call("search_docs", query="x")
    assert anthropic_tool_result(bad, "t")["is_error"] is True


def test_catalog_in_tool_description_and_instructions() -> None:
    r = support_skills(catalog="tool", instructions="  Be brief.  ")
    p = r.session().prompt()
    assert "catalog" not in [x.id for x in p.sections]
    assert p.sections[0].id == "instructions"
    assert "<available_skills>" in p.render("generic")["tools"][0]["description"]


def test_stable_tool_names_and_deferred_layout() -> None:
    r = support_skills()
    s = r.session()
    s.load("docs")
    p = s.prompt()
    assert p.stable_tool_names[0] == "load_skill"
    assert "search_docs" in p.stable_tool_names
    assert "lookup_order" in p.deferred_tool_names
    only_deferred = SkillRegistry(
        [Skill("a", "A.", tools=["t"])], tools=[__import__("helpers").plain_tool("t")], catalog_limit=0
    )
    assert only_deferred.session().prompt().render("anthropic")["tools"] is not None
