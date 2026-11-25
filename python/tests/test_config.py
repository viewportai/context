from __future__ import annotations

from typing import TYPE_CHECKING

import pytest
from viewportai.core import SpecError

from viewportai.context import ContextBudget, ContextError, env_config, load_config, load_skills
from viewportai.context.config import defined, to_budget, validate_config
from viewportai.context.testing import skills_dir

if TYPE_CHECKING:
    from pathlib import Path

PYPROJECT = """
[project]
name = "x"

[tool.viewport.context]
skills = ["my-skills"]
budget = 3000
expose = "bound"
router = "keyword:1"
always = ["voice"]
"""


def test_budget_forms() -> None:
    assert to_budget(None) is None
    assert to_budget(8000) == ContextBudget(input_tokens=8000)
    assert to_budget({"input_tokens": 5, "sections": {"a": 1}}) == ContextBudget(5, {"a": 1})
    b = ContextBudget(input_tokens=9)
    assert to_budget(b) is b
    assert b.to_wire() == {"input_tokens": 9}
    assert ContextBudget(sections={"a": 1}).to_wire() == {"sections": {"a": 1}}
    for bad in (-1, 1.5, True):
        with pytest.raises(ContextError):
            to_budget(bad)  # type: ignore[arg-type]
    with pytest.raises(ContextError):
        ContextBudget(input_tokens=-1)
    with pytest.raises(ContextError) as info:
        ContextBudget(sections={"a": -1})
    assert info.value.code == "context.budget_invalid"
    assert defined({"a": None, "b": 0, "c": []}) == {"b": 0, "c": []}


def test_env_config() -> None:
    assert env_config({}) == {}
    env = {
        "VIEWPORT_CONTEXT_BUDGET": "4000",
        "VIEWPORT_CONTEXT_COUNTER": "estimate",
        "VIEWPORT_CONTEXT_EXPOSE": "allowed",
        "VIEWPORT_CONTEXT_SKILLS": "a, b ,,c",
    }
    assert env_config(env) == {"budget": 4000, "counter": "estimate", "expose": "allowed", "skills": ["a", "b", "c"]}
    for key, value in (
        ("VIEWPORT_CONTEXT_BUDGET", "lots"),
        ("VIEWPORT_CONTEXT_BUDGET", "-3"),
        ("VIEWPORT_CONTEXT_EXPOSE", "sometimes"),
    ):
        with pytest.raises(ContextError) as info:
            env_config({key: value})
        assert info.value.code == "context.config_invalid"


def test_validate_config_collects_issues() -> None:
    assert validate_config(None, "f") == {}
    with pytest.raises(SpecError) as info:
        validate_config(
            {
                "budgt": 1,
                "expose": "x",
                "catalog_limit": -1,
                "always": "a",
                "skills": 3,
                "budget": -2,
                "discover": "maybe",
            },
            "f",
        )
    by_path = {i.path: i for i in info.value.issues}
    assert by_path["context.budgt"].suggestion == "budget"
    assert {
        "context.expose",
        "context.catalog_limit",
        "context.always",
        "context.skills",
        "context.budget",
        "context.discover",
    } <= set(by_path)
    with pytest.raises(SpecError):
        validate_config([1], "f")
    assert validate_config({"skills": "one", "always": ["a"], "budget": {"input_tokens": 3}}, "f")["skills"] == "one"


def test_load_config_from_pyproject(tmp_path: Path) -> None:
    assert load_config(cwd=tmp_path).file is None
    assert load_config(cwd=tmp_path).context == {}
    (tmp_path / "pyproject.toml").write_text(PYPROJECT)
    loaded = load_config(cwd=tmp_path)
    assert loaded.file == tmp_path / "pyproject.toml"
    assert loaded.context["skills"] == [str(tmp_path / "my-skills")]
    assert loaded.context["budget"] == 3000
    (tmp_path / "other.toml").write_text('[tool.viewport.context]\nskills = "solo"\n')
    assert load_config(cwd=tmp_path, file="other.toml").context["skills"] == [str(tmp_path / "solo")]
    (tmp_path / "empty.toml").write_text("[project]\n")
    assert load_config(cwd=tmp_path, file="empty.toml").context == {}
    with pytest.raises(ContextError) as missing:
        load_config(cwd=tmp_path, file="nope.toml")
    assert missing.value.code == "context.config_missing"
    (tmp_path / "bad.toml").write_text("= nope")
    with pytest.raises(ContextError) as bad:
        load_config(cwd=tmp_path, file="bad.toml")
    assert bad.value.code == "context.config_unloadable"
    (tmp_path / "wrong.toml").write_text("[tool.viewport.context]\nexpose = 'x'\n")
    with pytest.raises(SpecError):
        load_config(cwd=tmp_path, file="wrong.toml")


def test_precedence_arguments_over_env_over_file_over_defaults(tmp_path: Path) -> None:
    skills_dir({"voice": {"description": "Voice."}, "other": {"description": "Other."}}, tmp_path / "my-skills")
    (tmp_path / "pyproject.toml").write_text(PYPROJECT)
    from_file = load_skills(cwd=tmp_path, env={})
    assert from_file.names == ["other", "voice"]
    assert from_file.options.budget == ContextBudget(input_tokens=3000)
    assert from_file.options.expose == "bound"
    assert from_file.options.router is not None
    assert from_file.options.router.top_k == 1  # type: ignore[attr-defined]
    assert from_file.options.always == ("voice",)
    from_env = load_skills(cwd=tmp_path, env={"VIEWPORT_CONTEXT_BUDGET": "2000", "VIEWPORT_CONTEXT_EXPOSE": "allowed"})
    assert from_env.options.budget == ContextBudget(input_tokens=2000)
    assert from_env.options.expose == "allowed"
    explicit = load_skills(cwd=tmp_path, env={"VIEWPORT_CONTEXT_BUDGET": "2000"}, budget=1000, expose="deferred")
    assert explicit.options.budget == ContextBudget(input_tokens=1000)
    assert explicit.options.expose == "deferred"
    skip_file = load_skills(tmp_path / "my-skills", cwd=tmp_path, env={}, config=False)
    assert skip_file.options.budget is None
    assert skip_file.options.expose == "auto"
    named = load_skills(tmp_path / "my-skills", cwd=tmp_path, env={}, config=str(tmp_path / "pyproject.toml"))
    assert named.options.budget is not None
