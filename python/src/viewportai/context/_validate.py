"""Validation of Context's own documents (skill frontmatter, sidecar, session state) against the JSON Schemas in
``spec/schemas/context``, with issues normalized by ``viewportai.core.schema`` exactly as in TypeScript."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Final, Literal, cast

from viewportai.core import SpecError, SpecIssue, compile_matcher
from viewportai.core.schema import SpecSource, Validator, define_validator

from ._schemas import SCHEMAS
from ._shapes import as_list

if TYPE_CHECKING:
    from collections.abc import Sequence

    from viewportai.core import PathSegment
    from viewportai.core.yaml import SourcePosition

__all__ = ["OffsetSource", "issues_of", "offset_source", "validate_document"]

SchemaId = Literal["context/load-result/v1", "context/session-state/v1", "context/skill/v1", "context/skill-sidecar/v1"]


def _refine_triggers(value: object) -> list[SpecIssue]:
    """Trigger ``input`` and ``result`` matchers are checked by core's matcher compiler; a trigger is one kind."""
    triggers = cast("dict[str, Any]", value).get("triggers") if isinstance(value, dict) else None
    listed = as_list(triggers)
    if listed is None:
        return []
    issues: list[SpecIssue] = []
    for i, t in enumerate(listed):
        if not isinstance(t, dict):
            continue
        trigger = cast("dict[str, Any]", t)
        if "input" in trigger and "tool_called" in trigger:
            issues.append(
                SpecIssue(
                    path=f"triggers[{i}]",
                    code="context.trigger_two_kinds",
                    message=(
                        "A trigger is { input: <matcher> } or { tool_called: <tool>, result?: <matcher> }, not both."
                    ),
                )
            )
        elif "result" in trigger and "tool_called" not in trigger:
            issues.append(
                SpecIssue(
                    path=f"triggers[{i}].result",
                    code="context.trigger_result_without_tool",
                    message="result matches a tool's return value, so it needs tool_called next to it.",
                )
            )
        for key in ("input", "result"):
            if key not in trigger:
                continue
            try:
                compile_matcher(trigger[key], at=f"triggers[{i}].{key}")
            except SpecError as err:
                issues.extend(err.issues)
    return issues


_VALIDATORS: Final[dict[str, Validator[Any]]] = {
    sid: define_validator(schema, id=sid, refine=_refine_triggers, registry=[s for k, s in SCHEMAS.items() if k != sid])
    for sid, schema in SCHEMAS.items()
}


def issues_of(
    schema_id: SchemaId, value: object, *, source: SpecSource | None = None, file: str | None = None
) -> list[SpecIssue]:
    """Every issue for a Context document, sorted. Empty means valid."""
    return _VALIDATORS[schema_id].validate(value, source=source, file=file)


def validate_document(
    schema_id: SchemaId, value: object, *, source: SpecSource | None = None, file: str | None = None
) -> None:
    """Validate or raise a ``SpecError`` listing every issue."""
    issues = issues_of(schema_id, value, source=source, file=file)
    if issues:
        subject = (source.file if source is not None else None) or file or schema_id
        raise SpecError(issues, code="context.spec_invalid", subject=subject)


class OffsetSource:
    """A ``SpecSource`` whose line numbers are shifted, for YAML embedded in a larger file (SKILL.md frontmatter)."""

    def __init__(self, doc: SpecSource, lines: int) -> None:
        self._doc = doc
        self._lines = lines

    @property
    def file(self) -> str | None:
        return self._doc.file

    def locate(self, path: Sequence[PathSegment], part: Literal["key", "value"] = "value") -> SourcePosition | None:
        at = self._doc.locate(path, part)
        if at is None:
            return None
        from dataclasses import replace  # noqa: PLC0415

        return replace(at, line=at.line + self._lines)


def offset_source(doc: SpecSource, lines: int) -> OffsetSource:
    """Shift the lines a source reports by ``lines``."""
    return OffsetSource(doc, lines)
