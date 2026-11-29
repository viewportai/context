from __future__ import annotations

from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
from viewportai.core import SpecError

from helpers import TOOLS, issue_refund, lookup_order, plain_tool, support_skills
from viewportai.context import (
    ContextError,
    Skill,
    SkillNotFound,
    SkillRegistry,
    aload_skills,
    counters,
    from_dir,
    inline,
    load_skills,
)
from viewportai.context.testing import fake_skills, skills_dir, word_counter

if TYPE_CHECKING:
    from collections.abc import Mapping


def codes(err: SpecError) -> list[str]:
    return [i.code for i in err.issues]


def test_basic_lookup_and_iteration() -> None:
    r = support_skills()
    assert r.names == ["admin", "docs", "orders", "refunds", "voice"]
    assert len(r) == r.size == 5
    assert "orders" in r
    assert "x" not in r
    assert r.has("docs")
    assert [s.name for s in r] == r.names
    assert r.get("docs").tools == ("search_docs", "draft_reply")
    assert r.owners_of("lookup_order") == ["orders"]
    assert r.owners_of("nope") == []
    assert r.ambient == []
    assert r.warnings == []
    with pytest.raises(SkillNotFound) as info:
        r.get("ordrs")
    assert info.value.suggestion == "orders"
    assert 'Did you mean "orders"' in str(info.value)
    assert r.closure("refunds") == ["orders", "refunds"]
    assert r.closure("refunds") is r.closure("refunds")


def test_load_errors_are_collected() -> None:
    with pytest.raises(SpecError) as info:
        SkillRegistry(
            [
                Skill("a", "A.", tools=["missing_tool"], requires=["ghost"]),
                Skill("b", "B.", requires=["c"]),
                Skill("c", "C.", requires=["b"]),
            ],
            tools=[lookup_order],
        )
    got = codes(info.value)
    assert "context.tool_missing" in got
    assert "context.skill_missing" in got
    assert "context.requires_cycle" in got
    assert "context.tool_invalid" in got  # lookup_order is bound by nobody


def test_tool_problems() -> None:
    with pytest.raises(SpecError) as info:
        SkillRegistry([Skill("a", "A.", tools=["lookup_order"])], tools=[lookup_order, lookup_order])
    assert any("passed twice" in i.message for i in info.value.issues)
    with pytest.raises(SpecError) as info2:
        SkillRegistry([Skill("a", "A.", tools=["lookup_order"])], tools={"wrong": lookup_order})
    assert any("does not match" in i.message for i in info2.value.issues)
    with pytest.raises(SpecError) as info3:
        SkillRegistry([Skill("a", "A.")], tools=[], ambient=["ghost"])
    assert "context.tool_invalid" in codes(info3.value)


def test_tool_mapping_plain_functions_and_ambient() -> None:
    def echo(text: str) -> str:
        """Echo."""
        return text

    r = SkillRegistry(
        [Skill("a", "A.", tools=["lookup_order"])],
        tools={"lookup_order": lookup_order, "echo": echo},  # type: ignore[dict-item]
        unbound="ambient",
    )
    assert r.ambient == ["echo"]
    assert set(r.tools) == {"lookup_order", "echo"}
    r2 = SkillRegistry([Skill("a", "A.")], tools=[plain_tool("t")], ambient=["t"])
    assert r2.ambient == ["t"]


def test_duplicate_skill_policies() -> None:
    a1, a2 = Skill("a", "One."), Skill("a", "Two.")
    with pytest.raises(SpecError) as info:
        SkillRegistry([a1, a2])
    assert codes(info.value) == ["context.skill_duplicate"]
    assert SkillRegistry([a1, a2], on_conflict="last_wins").get("a").description == "Two."


def test_shadowable_sources_warn(tmp_path: Path) -> None:
    first = skills_dir({"a": {"description": "First."}}, tmp_path / "one")
    second = skills_dir({"a": {"description": "Second."}}, tmp_path / "two")
    r = load_skills([from_dir(first), from_dir(second, shadowable=True)], config=False, env={})
    assert r.get("a").description == "First."
    assert [w.code for w in r.warnings] == ["context.skill_shadowed"]
    assert [i.code for i in r.lint()] == ["context.skill_shadowed"]


def test_skill_budget_and_options_validation() -> None:
    with pytest.raises(SpecError) as info:
        SkillRegistry([Skill("a", "A.", "word " * 100, budget=5)], counter=word_counter())
    assert codes(info.value) == ["context.skill_over_budget"]
    with pytest.raises(SpecError) as info2:
        SkillRegistry([Skill("a", "A.")], always=["z"])
    assert codes(info2.value) == ["context.skill_missing"]
    with pytest.raises(ContextError):
        SkillRegistry([Skill("a", "A.")], catalog_limit=-1)
    with pytest.raises(ContextError):
        SkillRegistry([Skill("a", "A.")], budget=-5)
    with pytest.raises(ContextError):
        SkillRegistry([Skill("a", "A.")], counter="nope")


def test_inline_mapping_entries() -> None:
    r = SkillRegistry([{"name": "a", "description": "A."}])
    assert r.get("a").description == "A."
    with pytest.raises(SpecError):
        SkillRegistry([{"name": "BAD", "description": "A."}])


def test_configure_keeps_skills_and_changes_defaults() -> None:
    r = support_skills(budget=8000)
    small = r.configure(budget=4000, expose="deferred", always=["docs"])
    assert small.options.budget is not None
    assert small.options.budget.input_tokens == 4000
    assert small.options.expose == "deferred"
    assert small.options.always == ("docs",)
    assert {"voice", "docs"} <= set(small.session().loaded_names)
    assert r.options.expose == "auto"
    assert small.get("docs") is r.get("docs")
    with pytest.raises(SpecError):
        r.configure(required=["nope"])


def test_tokens_and_digest() -> None:
    r = fake_skills(
        {"a": {"description": "One two.", "body": "three four five", "tools": ["t1"]}}, counter=word_counter()
    )
    t = r.tokens("a")
    assert (t.instructions, t.tools) == (3, 3)
    assert r.tool_tokens("t1") == 3
    assert r.tool_tokens("t1") == 3
    other = counters.estimate()
    assert r.tool_tokens("t1", other) > 3
    with pytest.raises(ContextError):
        r.tool_tokens("ghost")
    assert r.digest == r.digest
    assert r.digest.startswith("sha256:")
    assert r.digest != fake_skills({"a": {"description": "Changed."}}).digest


def test_lint_rules() -> None:
    r = SkillRegistry(
        [
            Skill("a", "Uses {{ now }}.", "Today is ${date}."),
            Skill("m", "Manual.", loading="manual"),
            Skill("b", "Needs manual.", requires=["m"]),
            Skill("long", "Long.", "\n".join(f"line {i}" for i in range(600))),
            Skill("huge", "Huge.", "word " * 6000),
        ],
        instructions="Now is {{time}}",
    )
    got = {(i.skill, i.code) for i in r.lint()}
    assert (None, "context.nondeterministic") in got
    assert ("a", "context.nondeterministic") in got
    assert ("b", "context.requires_manual") in got
    assert ("long", "context.skill_long") in got
    assert ("huge", "context.skill_long") in got


def test_lint_portable(tmp_path: Path) -> None:
    root = tmp_path / "s" / "a"
    root.mkdir(parents=True)
    (root / "SKILL.md").write_text("---\nname: a\ndescription: A.\npriority: 60\n---\nBody\n")
    r = load_skills(tmp_path / "s", config=False, env={})
    assert r.lint() == []
    issues = r.lint(portable=True)
    assert [(i.code, i.severity, i.path) for i in issues] == [("context.not_portable", "error", "priority")]


def test_load_skills_sources_and_conflicting_forms(tmp_path: Path) -> None:
    root = skills_dir({"a": {"description": "A.", "tools": ["lookup_order"]}}, tmp_path)
    r = load_skills(str(root), config=False, env={}, tools=[lookup_order])
    assert r.names == ["a"]
    r2 = load_skills([root, inline([Skill("z", "Z.")])], config=False, env={}, tools=[lookup_order])
    assert r2.names == ["a", "z"]
    with pytest.raises(SpecError) as info:
        load_skills(root, config=False, env={}, strict=True)  # lookup_order not passed
    assert "context.tool_missing" in codes(info.value)


def test_load_skills_cwd_and_default_dir(tmp_path: Path) -> None:
    skills_dir({"a": {"description": "A."}}, tmp_path / "skills")
    r = load_skills(cwd=tmp_path, env={})
    assert r.names == ["a"]
    r2 = load_skills(cwd=tmp_path, env={"VIEWPORT_CONTEXT_SKILLS": str(tmp_path / "skills")})
    assert r2.names == ["a"]


def test_discover_agents(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    home = tmp_path / "home"
    skills_dir({"h": {"description": "Home."}}, home / ".agents" / "skills")
    skills_dir({"p": {"description": "Project."}}, tmp_path / "proj" / ".claude" / "skills")
    monkeypatch.setattr(Path, "home", lambda: home)
    r = load_skills(cwd=tmp_path / "proj", env={}, discover="agents", config=False)
    assert r.names == ["h", "p"]


async def test_aload_skills_async_sources_and_remote_counter(tmp_path: Path) -> None:
    class Remote:
        label = "remote"

        def read(self) -> list[Any]:
            raise AssertionError("aread is preferred")

        async def aread(self) -> list[Any]:
            return [Skill("remote", "From far away.", "Body of the skill.")]

    calls: list[str] = []

    async def count_one(text: str) -> int:
        calls.append(text)
        return len(text.split()) + 3

    counter = counters.remote("fake", count_one)
    r = await aload_skills(Remote(), config=False, env={}, counter=counter, instructions="Base.")
    assert r.get("remote").name == "remote"
    assert calls
    assert calls[0] == "x"
    assert counter.count("Body of the skill.") == 4  # warmed: 4 words + framing 3 - 3
    assert counter.count("never seen before words") > 0  # falls back to the estimator
    plain = await aload_skills(inline([Skill("a", "A.")]), config=False, env={})
    assert plain.names == ["a"]


def test_remote_counter_needs_async_loading() -> None:
    async def count_one(text: str) -> int:
        return 1

    async def inside() -> None:
        with pytest.raises(ContextError) as info:
            load_skills(inline([Skill("a", "A.")]), config=False, env={}, counter=counters.remote("r", count_one))
        assert info.value.code == "context.async_required"

    import asyncio

    asyncio.run(inside())
    # outside a running loop the sync form warms the counter itself
    r = load_skills(inline([Skill("a", "A.")]), config=False, env={}, counter=counters.remote("r", count_one))
    assert r.names == ["a"]


def test_tools_mapping_type() -> None:
    m: Mapping[str, Any] = {"issue_refund": issue_refund}
    r = SkillRegistry([Skill("a", "A.", tools=["issue_refund"])], tools=m)
    assert list(r.tools) == ["issue_refund"]
    assert len(TOOLS) == 4
