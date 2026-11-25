"""Lint: problems as data."""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final, Literal

from viewportai.core import SpecIssue

from .skill import SPEC_KEYS

if TYPE_CHECKING:
    from .registry import SkillRegistry

__all__ = ["RECOMMENDED_MAX_LINES", "RECOMMENDED_MAX_TOKENS", "LintIssue", "lint_registry"]

RECOMMENDED_MAX_TOKENS: Final = 5000
"""Instruction length the Agent Skills spec recommends staying under (tokens)."""
RECOMMENDED_MAX_LINES: Final = 500
"""Instruction length the Agent Skills spec recommends staying under (lines)."""

# Text that renders differently on every request breaks the cached prefix: `{{ now }}`, `{{date}}`, `${uuid}`.
_NONDETERMINISTIC: Final = re.compile(r"(\{\{\s*|\$\{\s*)(now|date|today|time|timestamp|uuid|random)\b", re.IGNORECASE)


@dataclass(frozen=True, slots=True)
class LintIssue(SpecIssue):
    """A problem ``lint`` found. ``error`` fails ``viewport-context lint``; ``warning`` is reported only."""

    severity: Literal["error", "warning"] = "warning"
    skill: str | None = None
    """The skill the issue is about, if any."""


def lint_registry(registry: SkillRegistry, *, portable: bool = False) -> list[LintIssue]:
    """Implementation of ``SkillRegistry.lint``. Sorted by file, skill, path, code."""
    out: list[LintIssue] = [
        LintIssue(w.path, w.code, w.message, w.suggestion, w.file, w.line, w.column, "warning")
        for w in registry.warnings
    ]
    counter = registry.options.counter
    if _NONDETERMINISTIC.search(registry.options.instructions):
        out.append(
            LintIssue(
                path="instructions",
                code="context.nondeterministic",
                message=(
                    "Base instructions reference a time, date or random id. "
                    "Pass per-request values as a turn section (extra)."
                ),
            )
        )
    for s in registry:

        def at(
            path: str,
            code: str,
            message: str,
            severity: Literal["error", "warning"] = "warning",
            *,
            skill: str = s.name,
            file: str | None = s.location,
        ) -> None:
            out.append(LintIssue(path=path, code=code, message=message, file=file, severity=severity, skill=skill))

        if _NONDETERMINISTIC.search(s.instructions) or _NONDETERMINISTIC.search(s.description):
            at(
                "instructions",
                "context.nondeterministic",
                f'Skill "{s.name}" references a time, date or random id, which breaks prompt caching. '
                "Pass it as a turn section.",
            )
        tokens = counter.count(s.instructions)
        if tokens > RECOMMENDED_MAX_TOKENS:
            at(
                "instructions",
                "context.skill_long",
                f'Skill "{s.name}" instructions are {tokens} tokens ({counter.name}); the Agent Skills spec '
                f"recommends under {RECOMMENDED_MAX_TOKENS}. Move detail into resources.",
            )
        lines = 0 if s.instructions == "" else len(s.instructions.split("\n"))
        if lines > RECOMMENDED_MAX_LINES:
            at(
                "instructions",
                "context.skill_long",
                f'Skill "{s.name}" instructions are {lines} lines; the Agent Skills spec recommends under '
                f"{RECOMMENDED_MAX_LINES}.",
            )
        if s.loading not in ("manual", "always"):
            manual = [n for n in registry.closure(s.name) if n != s.name and registry.get(n).loading == "manual"]
            if manual:
                at(
                    "requires",
                    "context.requires_manual",
                    f'Skill "{s.name}" requires manual skill{"s" if len(manual) > 1 else ""} {", ".join(manual)}, '
                    "so the model can never load it.",
                )
        if portable:
            for key in s.frontmatter_keys:
                if key not in SPEC_KEYS:
                    at(
                        key,
                        "context.not_portable",
                        f'"{key}" is not an Agent Skills field; strict consumers (claude.ai uploads, skills-ref) '
                        "reject it. Run viewport-context export --portable.",
                        "error",
                    )
    return sorted(out, key=lambda i: (i.file or "", i.skill or "", i.path, i.code))
