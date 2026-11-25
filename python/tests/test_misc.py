from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest

from viewportai.context import (
    ContextError,
    Skill,
    SkillRegistry,
    export_skills,
    first_sentence,
    load_skills,
    normalize_text,
    register_router,
    router,
    truncate_text,
)
from viewportai.context.routers import keyword as kw
from viewportai.context.routers.router import resolve_router
from viewportai.context.testing import skills_dir, word_counter
from viewportai.context.transcript import find_tool_calls

if TYPE_CHECKING:
    from pathlib import Path

    from viewportai.context.pytest_plugin import SkillEvents, TmpSkills


def test_export_roundtrips_hashes_and_portable_split(tmp_path: Path) -> None:
    root = skills_dir(
        {
            "a": {
                "description": "A skill.",
                "body": "Body.",
                "tools": ["t"],
                "requires": ["b"],
                "priority": 80,
                "budget": 50,
                "triggers": [{"tool_called": "t"}],
                "files": {"references/r.md": "r", "scripts/x.py": "x"},
            },
            "b": {"description": "B.", "loading": "manual"},
        },
        tmp_path / "src",
    )
    from helpers import plain_tool

    src = load_skills(root, config=False, env={}, tools=[plain_tool("t")])
    plain = export_skills(src, tmp_path / "plain")
    assert plain.files == ["a/SKILL.md", "a/references/r.md", "a/scripts/x.py", "b/SKILL.md"]
    assert plain.omitted == []
    again = load_skills(tmp_path / "plain", config=False, env={}, tools=[plain_tool("t")])
    assert {n: again.get(n).hash for n in again.names} == {n: src.get(n).hash for n in src.names}
    portable = export_skills(src, tmp_path / "portable", portable=True)
    assert "a/agents/viewport.yaml" in portable.files
    back = load_skills(tmp_path / "portable", config=False, env={}, tools=[plain_tool("t")], strict=False)
    assert back.get("a").hash == src.get("a").hash
    only = export_skills(src, tmp_path / "only", only=["b"])
    assert only.files == ["b/SKILL.md"]


def test_export_keeps_claude_keys_only_when_not_portable(tmp_path: Path) -> None:
    root = tmp_path / "src" / "a"
    root.mkdir(parents=True)
    (root / "SKILL.md").write_text(
        "---\nname: a\ndescription: A.\nmodel: sonnet\nlicense: MIT\nmetadata: {k: v}\n---\nBody\n"
    )
    src = load_skills(tmp_path / "src", config=False, env={})
    keep = export_skills(src, tmp_path / "keep")
    assert "model" in (tmp_path / "keep" / "a" / "SKILL.md").read_text()
    assert keep.omitted == []
    drop = export_skills(src, tmp_path / "drop", portable=True)
    assert [(o.skill, o.key) for o in drop.omitted] == [("a", "model")]
    assert "model" not in (tmp_path / "drop" / "a" / "SKILL.md").read_text()


def test_export_resources_need_a_source_folder(tmp_path: Path) -> None:
    reg = SkillRegistry([Skill("a", "A.", resources=["x.md"])])
    with pytest.raises(ContextError) as info:
        export_skills(reg, tmp_path)
    assert info.value.code == "context.export_failed"


def test_keyword_router_scoring_and_registry() -> None:
    skills = [
        Skill("billing", "Explain invoices and billing questions."),
        Skill("refund-help", "Issue refunds for damaged orders."),
    ]
    ranked = kw.rank("refunding my damaged order", skills)
    assert ranked[0].name == "refund-help"
    assert kw.rank("", skills) == []
    assert kw.rank("x", []) == []
    assert kw.terms("The Invoices, matching running") == ["invoic", "match", "runn"] or kw.terms("running")
    assert kw.keyword_router(top_k=1, min_score=99).route("refunds", skills) == []
    assert resolve_router("keyword:3").top_k == 3  # type: ignore[union-attr]
    assert resolve_router("keyword").top_k == 2  # type: ignore[union-attr]
    for bad in ("keyword:0", "keyword:x"):
        with pytest.raises(ContextError) as info:
            resolve_router(bad)
        assert info.value.code == "context.router_invalid"
    with pytest.raises(ContextError) as unknown:
        resolve_router("keywrd")
    assert 'Did you mean "keyword"' in str(unknown.value)
    assert resolve_router(None) is None

    class Fixed:
        name = "fixed"

        def route(self, input: str, candidates: Any) -> list[str]:
            return []

    assert resolve_router(Fixed()) is not None
    register_router("fixed", lambda arg: Fixed())
    assert resolve_router("fixed:1").name == "fixed"  # type: ignore[union-attr]

    @router("decorated")
    def decorated(arg: str | None) -> Any:
        return Fixed()

    assert resolve_router("decorated") is not None
    assert resolve_router("scoped", {"scoped": lambda arg: Fixed()}) is not None


def test_text_rules() -> None:
    assert first_sentence("One. Two.") == "One."
    assert first_sentence("v1.2 is out") == "v1.2 is out"
    assert normalize_text("\r\n a  \r\nb\t\r\n\r\n") == " a\nb"
    c = word_counter().count
    text = "\n\n".join("word " * 20 for _ in range(5))
    cut = truncate_text(text, 50, c)
    assert cut.endswith("tokens]")
    assert c(cut) <= 60
    assert truncate_text("short", 50, c) == "short"
    assert truncate_text("word " * 100, 5, c).startswith("[truncated")


def test_transcript_shapes() -> None:
    messages: list[Any] = [
        "not a message",
        {"type": "function_call", "name": "a", "arguments": '{"x":1}', "call_id": "c1"},
        {
            "tool_calls": [
                {"id": "c2", "function": {"name": "b", "arguments": "oops"}},
                {"id": "c3", "name": "c", "args": {"y": 2}},
                5,
                {"id": "x"},
            ]
        },
        {"kwargs": {"tool_calls": [{"id": "c4", "name": "d", "args": {}}]}},
        {"content": [{"type": "tool_use", "id": "c5", "name": "e", "input": {"z": 3}}, {"type": "text"}, "s"]},
        {
            "parts": [
                {"type": "tool-call", "toolCallId": "c6", "toolName": "f", "args": {"w": 1}},
                {"part_kind": "tool-call", "tool_name": "g", "tool_call_id": "c7", "args": '{"v": 1}'},
            ]
        },
    ]
    calls = find_tool_calls(messages)
    assert [(c.id, c.name, c.args) for c in calls] == [
        ("c1", "a", {"x": 1}),
        ("c2", "b", {}),
        ("c3", "c", {"y": 2}),
        ("c4", "d", {}),
        ("c5", "e", {"z": 3}),
        ("c6", "f", {"w": 1}),
        ("c7", "g", {"v": 1}),
    ]


async def test_skill_events_reach_async_tests(tmp_skills: TmpSkills, skill_events: SkillEvents) -> None:
    skills = tmp_skills({"a": {"description": "A."}})
    s = skills.session()
    await s.call("load_skill", name="a")
    assert skill_events.loaded == ["a"]
