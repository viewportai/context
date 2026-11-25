from __future__ import annotations

from typing import TYPE_CHECKING

from helpers import issue_refund, lookup_order, support_skills
from viewportai.context import load_skills
from viewportai.context.testing import (
    call,
    fake_skills,
    fake_tool,
    fixed_counter,
    load,
    say,
    script,
    skills_dir,
    word_counter,
)

if TYPE_CHECKING:
    from pathlib import Path

    import pytest

    from viewportai.context.pytest_plugin import SkillEvents, TmpSkills


async def test_script_runs_through_session_call(tmp_skills: TmpSkills) -> None:
    skills = tmp_skills(
        {"refunds": {"description": "Refund orders.", "tools": ["issue_refund"], "body": "Be careful."}},
        tools=[issue_refund],
        counter=word_counter(),
    )
    session = skills.session()
    run = await script(load("refunds"), call("issue_refund", order_id="A-1001", amount=5), say("Done")).run(session)
    assert session.loaded == ["refunds"]
    assert "refunds" in session
    assert (await session.call("lookup_order", order_id="x")).error is not None
    assert [r.ok for r in run.results] == [True, True]
    assert run.output == "Done"
    assert run.results[1].value == {"refund_id": "R-1001"}
    assert run.cache_invalidations <= 1
    assert run.cache_invalidations_for("anthropic") <= 1
    assert run.cache_invalidations_for("openai") >= 0
    assert run.cache_invalidations_for("gemini") >= 0
    assert session.prompt("hi").shares_prefix_with(session.prompt("bye"))
    assert len(run.prompts) == 3
    assert run.messages[0] == {"role": "user", "content": "Scripted input."}


def test_script_shape() -> None:
    s = script(load("a"), call("t", x=1), say("bye"))
    assert s.tool_calls() == [("load_skill", {"name": "a"}), ("t", {"x": 1})]
    assert s.tool_calls("activate")[0][0] == "activate"
    assert s.final_text == "bye"
    assert script(load("a")).final_text is None
    assert script().final_text is None


async def test_cache_invalidations_counts_breaks() -> None:
    skills = support_skills(expose="bound")
    session = skills.session()
    run = await script(load("docs"), load("refunds"), say("ok")).run(session)
    # model loads live in the transcript, so the generic prefix never breaks; the bound tools array does
    assert run.cache_invalidations == 0
    assert run.cache_invalidations_for("openai") == 2


def test_fakes() -> None:
    reg = fake_skills({"a": {"description": "A.", "tools": ["t1", "t2"], "instructions": "x"}}, tools=[fake_tool("t1")])
    assert set(reg.tools) == {"t1", "t2"}
    mapped = fake_skills({"a": {"description": "A.", "tools": ["t1"]}}, tools={"t1": fake_tool("t1")})
    assert set(mapped.tools) == {"t1"}
    assert fixed_counter(3).count("x") == 3


async def test_fake_tool_executes() -> None:
    reg = fake_skills({"a": {"description": "A.", "tools": ["t"]}})
    s = reg.session()
    s.load("a")
    assert (await s.call("t", x=1)).value == {"tool": "t", "args": {"x": 1}}


def test_skills_dir_writes_real_files(tmp_path: Path) -> None:
    root = skills_dir(
        {
            "a": {
                "description": 'Quote "x".',
                "body": "B",
                "requires": ["b"],
                "loading": "model",
                "priority": 60,
                "budget": 100,
                "triggers": [{"tool_called": "t"}],
                "tools": ["lookup_order"],
                "sidecar": "version: '2'\n",
                "files": {"references/r.md": "r"},
            },
            "b": {"description": "B."},
        },
        tmp_path,
    )
    assert (root / "a" / "SKILL.md").read_text().startswith("---\nname: a\n")
    r = load_skills(root, config=False, env={}, tools=[lookup_order])
    assert r.get("a").version == "2"
    assert r.get("a").triggers == ({"tool_called": "t"},)
    assert skills_dir({"z": {"description": "Z."}}).exists()


def test_skills_fixture_loads_the_project(pytester: pytest.Pytester) -> None:
    pytester.makeini("[pytest]\n")  # a project root of its own, not the repo's pyproject
    pytester.makeconftest('pytest_plugins = ["viewportai.context.pytest_plugin"]')
    skills_dir({"hello": {"description": "Say hello."}}, pytester.path / "skills")
    pytester.makepyfile(
        """
        def test_it(skills):
            assert skills.names == ["hello"]
        """
    )
    pytester.runpytest_inprocess("-p", "no:viewport_context").assert_outcomes(passed=1)


def test_skill_events_fixture_captures(tmp_skills: TmpSkills, skill_events: SkillEvents) -> None:
    reg = tmp_skills({"a": {"description": "A.", "body": "Body."}})
    s = reg.session()
    s.load("a")
    s.prompt("hi")
    assert skill_events.loaded == ["a"]
    assert [e.type for e in skill_events] == ["skill_load", "context_assembly"]
    assert len(skill_events.of_type("skill_load")) == 1
