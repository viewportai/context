"""Export skills as Agent Skills folders."""

from __future__ import annotations

import json
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any

from .errors import ContextError
from .skill import ALWAYS_PRIORITY, DEFAULT_PRIORITY, Skill

if TYPE_CHECKING:
    from collections.abc import Sequence

    from .registry import SkillRegistry

__all__ = ["ExportResult", "Omitted", "export_skills"]


@dataclass(frozen=True, slots=True)
class Omitted:
    """A frontmatter key left out of a portable copy."""

    skill: str
    key: str


@dataclass(frozen=True, slots=True)
class ExportResult:
    """What ``export_skills`` wrote."""

    files: list[str]
    """Files written, relative to the output directory, sorted."""
    omitted: list[Omitted]
    """Frontmatter keys left out of portable copies, per skill."""


def export_skills(
    registry: SkillRegistry, out: str | Path, *, portable: bool = False, only: Sequence[str] | None = None
) -> ExportResult:
    """Write each skill as a folder (``<out>/<name>/SKILL.md``, optional ``agents/viewport.yaml``, and its resources
    copied from the source folder) that re-parses to the same content hash.

    ``portable=True`` writes Agent Skills-clean folders: SKILL.md frontmatter holds only the six spec fields, Viewport
    fields move to ``agents/viewport.yaml``, and other clients' keys (Claude Code) are left out and reported in
    ``omitted`` (``disable-model-invocation: true`` survives as ``loading: manual``). Default: everything in the
    frontmatter. ``only`` exports just those skills.

    ::

        export_skills(skills, "dist/skills", portable=True)  # ready for claude.ai or /v1/skills uploads
    """
    files: list[str] = []
    omitted: list[Omitted] = []
    for name in only if only is not None else registry.names:
        s = registry.get(name)
        directory = Path(out) / s.name
        directory.mkdir(parents=True, exist_ok=True)
        front = _spec_fields(s)
        viewport = _viewport_fields(s)
        claude = dict(s.extensions.get("claude_code", {}))
        if portable:
            omitted.extend(Omitted(s.name, key) for key in claude)
        else:
            front.update(viewport)
            front.update(claude)
        body = f"{s.instructions}\n" if s.instructions else ""
        (directory / "SKILL.md").write_text(f"---\n{_yaml_lines(front)}---\n{body}", encoding="utf-8")
        files.append(f"{s.name}/SKILL.md")
        if portable and viewport:
            (directory / "agents").mkdir(parents=True, exist_ok=True)
            (directory / "agents" / "viewport.yaml").write_text(_yaml_lines(viewport), encoding="utf-8")
            files.append(f"{s.name}/agents/viewport.yaml")
        if s.resources:
            if not s.location:
                raise ContextError(
                    "context.export_failed", f'Skill "{s.name}" lists resources but has no source folder.'
                )
            src = os.path.realpath(os.path.dirname(s.location))
            for rel in s.resources:
                source = os.path.realpath(os.path.join(src, rel))
                if not source.startswith(src + os.sep):
                    raise ContextError(
                        "context.resource_outside_skill", f'Resource "{rel}" resolves outside skill "{s.name}".'
                    )
                dest = directory.joinpath(*rel.split("/"))
                dest.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(source, dest)
                files.append(f"{s.name}/{rel}")
    return ExportResult(sorted(files), omitted)


def _spec_fields(s: Skill) -> dict[str, Any]:
    """The Agent Skills fields, in spec order."""
    out: dict[str, Any] = {"name": s.name, "description": s.description}
    if s.license is not None:
        out["license"] = s.license
    if s.compatibility is not None:
        out["compatibility"] = s.compatibility
    if s.metadata:
        out["metadata"] = dict(s.metadata)
    if s.allowed_tools is not None:
        out["allowed-tools"] = s.allowed_tools
    return out


def _viewport_fields(s: Skill) -> dict[str, Any]:
    """Viewport fields that differ from their defaults."""
    default_priority = ALWAYS_PRIORITY if s.loading == "always" else DEFAULT_PRIORITY
    out: dict[str, Any] = {}
    if s.tools:
        out["tools"] = list(s.tools)
    if s.requires:
        out["requires"] = list(s.requires)
    if s.loading != "model":
        out["loading"] = s.loading
    if s.triggers:
        out["triggers"] = [dict(t) for t in s.triggers]
    if s.priority != default_priority:
        out["priority"] = s.priority
    if s.budget is not None:
        out["budget"] = s.budget
    if s.version is not None:
        out["version"] = s.version
    return out


def _yaml_lines(fields: dict[str, Any]) -> str:
    """One ``key: <JSON>`` line per field. JSON is valid YAML 1.2 flow syntax, so values round-trip exactly."""
    return "".join(f"{k}: {json.dumps(v, ensure_ascii=False, separators=(',', ':'))}\n" for k, v in fields.items())
