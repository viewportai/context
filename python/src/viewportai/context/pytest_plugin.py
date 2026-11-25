"""The pytest plugin (``pytest11`` entry point ``viewport_context``).

Fixtures are named for what they give, never ``context`` (FOUNDATIONS 9):

- ``tmp_skills``: a factory that writes real SKILL.md files to a temp dir and returns the loaded registry.
- ``skills``: the project's ``skills/`` loaded with its config (``[tool.viewport.context]``).
- ``skill_events``: captures the ``skill_load``, ``skill_unload`` and ``context_assembly`` events of the test.
"""

from __future__ import annotations

from collections.abc import Callable, Iterator, Mapping
from typing import TYPE_CHECKING, Any, Unpack

import pytest
from viewportai.core import Event, with_sink

from .registry import RegistryOptions, SkillRegistry, load_skills
from .testing import FakeSkillSpec, skills_dir

if TYPE_CHECKING:
    from pathlib import Path

__all__ = ["SkillEvents", "TmpSkills"]


class SkillEvents(list[Event]):
    """A list of captured events with helpers."""

    def of_type(self, kind: str) -> list[Event]:
        """The captured events of one type (``skill_load``, ``skill_unload``, ``context_assembly``)."""
        return [e for e in self if e.type == kind]

    @property
    def loaded(self) -> list[str]:
        """Names of skills whose load succeeded, in order."""
        loads: list[Any] = [e for e in self if e.type == "skill_load"]
        return [e.skill for e in loads if getattr(e, "status", "loaded") == "loaded"]


TmpSkills = Callable[..., SkillRegistry]


@pytest.fixture
def tmp_skills(tmp_path: Path) -> TmpSkills:
    """Write real SKILL.md files for a spec to a temp dir and load them::

    skills = tmp_skills({"refunds": {"description": "Refund orders.", "tools": ["issue_refund"]}}, tools=[issue_refund])
    """

    def make(spec: Mapping[str, FakeSkillSpec], **options: Unpack[RegistryOptions]) -> SkillRegistry:
        root = skills_dir(spec, tmp_path / "skills")
        return load_skills(root, config=False, env={}, **options)

    return make


@pytest.fixture
def skills(request: pytest.FixtureRequest) -> SkillRegistry:
    """The project's skills, loaded from the pytest root directory with its config."""
    options: dict[str, Any] = {"cwd": request.config.rootpath}
    return load_skills(**options)


@pytest.fixture
def skill_events() -> Iterator[SkillEvents]:
    """Captures Context events emitted during the test (through the ambient sink)."""
    events = SkillEvents()
    with with_sink(events.append):
        yield events
