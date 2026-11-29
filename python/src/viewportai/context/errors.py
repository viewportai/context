"""Errors Context raises. Every one is a ``ViewportError``, so ``isinstance(err, ViewportError)`` also holds.

Model mistakes (an unknown skill name, an over-budget load, an unbound tool) are values the model can read, never
exceptions. These are for code that uses Context wrong, or for the world breaking.
"""

from __future__ import annotations

from typing import TYPE_CHECKING

from viewportai.core import ViewportError

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

__all__ = [
    "ContextBudgetExceeded",
    "ContextError",
    "SkillNotFound",
    "ToolNotLoaded",
    "fmt",
    "suggest",
]


class ContextError(ViewportError):
    """Base class for every error Context raises.

    ::

        try:
            session.load("typo")
        except ContextError as err:
            print(err.code)
    """


class SkillNotFound(ContextError):
    """Code asked for a skill that does not exist (code ``context.skill_not_found``). A model asking gets a
    ``not_found`` value instead."""

    skill: str
    """The name that was asked for."""
    suggestion: str | None
    """The closest known name, if any."""

    def __init__(self, skill: str, suggestion: str | None = None) -> None:
        hint = f' Did you mean "{suggestion}"?' if suggestion else ""
        details: dict[str, object] = {"skill": skill}
        if suggestion is not None:
            details["suggestion"] = suggestion
        super().__init__("context.skill_not_found", f'No skill named "{skill}".{hint}', details=details)
        self.skill = skill
        self.suggestion = suggestion


class ContextBudgetExceeded(ContextError):
    """Raised by ``prompt.raise_for_budget()`` (code ``context.budget_exceeded``) when what Context must send does
    not fit.

    ::

        session.prompt(user_input).raise_for_budget()
    """

    used: int
    """Tokens the prompt needs."""
    limit: int
    """The ``input_tokens`` limit, or the smallest section cap that was exceeded."""

    def __init__(self, used: int, limit: int, detail: str) -> None:
        super().__init__(
            "context.budget_exceeded",
            f"Context needs {fmt(used)} tokens but the budget is {fmt(limit)}. {detail}",
            details={"used": used, "limit": limit},
        )
        self.used = used
        self.limit = limit


class ToolNotLoaded(ContextError):
    """Raised by the binding guard (code ``context.tool_not_loaded``) when a tool is called while none of its skills
    is loaded, or in the same model step as the ``load_skill`` that bound it (``next_step`` names that skill).
    ``session.call`` turns it into a refused ``ToolResult``."""

    tool: str
    """The refused tool."""
    skills: Sequence[str]
    """Skills that bind it and the model may load, sorted. Loading any one makes the tool callable. Empty when
    none can: the tool cannot be used in this session."""

    def __init__(self, tool: str, skills: Sequence[str], *, next_step: str | None = None, later: bool = False) -> None:
        which = f"the {skills[0]} skill" if len(skills) == 1 else f"one of these skills: {', '.join(skills)}"
        message = (
            f"{tool} is not available yet: the {next_step} skill was loaded in this same step. "
            f"Read its instructions, then call {tool} in your next step."
            if next_step is not None
            else f"{tool} is not available. Load {which} first."
            if skills
            else f"{tool} is not available right now."
            if later
            else f"{tool} cannot be used in this session."
        )
        details: Mapping[str, object] = {"tool": tool, "skills": list(skills)}
        super().__init__("context.tool_not_loaded", message, details=details)
        self.tool = tool
        self.skills = skills


def fmt(n: float) -> str:
    """An integer with thousands separators (``1,184``), rounding half up like JavaScript's ``Math.round``."""
    return f"{int(n // 1 + (1 if n - n // 1 >= 0.5 else 0)):,}"


def suggest(hint: str | None) -> str:
    """`` Did you mean "x"?`` for a did-you-mean candidate, or nothing."""
    return f' Did you mean "{hint}"?' if hint else ""
