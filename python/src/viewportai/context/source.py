"""Where skills come from: directories on disk, or skills defined in code."""

from __future__ import annotations

import os
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Protocol, runtime_checkable

from .errors import ContextError

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from .skill import Skill

__all__ = [
    "MAX_DEPTH",
    "MAX_DIRS",
    "MAX_FILE_BYTES",
    "MAX_RESOURCES",
    "RawSkill",
    "SkillSource",
    "from_dir",
    "inline",
]

MAX_DEPTH: Final = 6
"""Deepest directory level scanned (agentskills.io client guide)."""
MAX_DIRS: Final = 2000
"""Most directories scanned under one root."""
MAX_RESOURCES: Final = 1000
"""Most resources listed per skill."""
MAX_FILE_BYTES: Final = 1024 * 1024
"""Largest SKILL.md, and largest resource file read."""

_SKILL_FILE: Final = "SKILL.md"
_SIDECAR: Final = ("agents", "viewport.yaml")


@dataclass(frozen=True, slots=True)
class RawSkill:
    """A SKILL.md read from somewhere, not yet parsed."""

    text: str
    file: str
    dir_name: str
    resources: tuple[str, ...] = ()
    sidecar_text: str | None = None
    sidecar_file: str | None = None


@runtime_checkable
class SkillSource(Protocol):
    """Where skills come from. Implement this for a database, a package or a remote store. ``read()`` returns raw
    SKILL.md files, ``Skill`` values or keyword mappings for ``Skill(...)``. Sources that need IO may add
    ``async def aread()``, which ``aload_skills`` prefers; ``readResource`` equivalents are optional
    (``read_resource(skill, path) -> str``) and ``shadowable = True`` makes a skill whose name an earlier source
    already defined a warning (``context.skill_shadowed``) instead of an error.

    ::

        class FromDb:
            label = "db"
            def read(self):
                return [{"name": row.name, "description": row.desc} for row in db.skills()]
    """

    @property
    def label(self) -> str:
        """Shown in duplicate-skill messages."""
        ...

    def read(self) -> Sequence[RawSkill | Skill | Mapping[str, Any]]:
        """Every skill this source holds."""
        ...


class _Inline:
    def __init__(self, skills: Sequence[Skill | Mapping[str, Any]], label: str) -> None:
        self.label = label
        self._skills = list(skills)

    def read(self) -> list[RawSkill | Skill | Mapping[str, Any]]:
        return list(self._skills)


def inline(skills: Sequence[Skill | Mapping[str, Any]], label: str = "inline") -> SkillSource:
    """Skills defined in code.

    ::

        load_skills([from_dir("skills"), inline([Skill(name="voice", description="Tone.")])])
    """
    return _Inline(skills, label)


def _inside(directory: str, target: str) -> bool:
    return target.startswith(directory + os.sep)


class DirSource:
    """Skills from a directory on disk: ``<root>/<name>/SKILL.md``, plus optional ``agents/viewport.yaml`` and
    resources. Hidden entries and ``node_modules`` are skipped. Symlinked directories are not followed; a symlinked
    SKILL.md or resource is used only when its target is inside the root (SKILL.md) or the skill directory
    (resources)."""

    def __init__(
        self, root: str | Path, *, recursive: bool = False, shadowable: bool = False, optional: bool = False
    ) -> None:
        self.label = str(root)
        self.shadowable = shadowable
        self._root = str(root)
        self._recursive = recursive
        self._optional = optional

    def read(self) -> list[RawSkill | Skill | Mapping[str, Any]]:
        try:
            real_root = os.path.realpath(self._root, strict=True)
        except OSError as err:
            if self._optional:
                return []
            raise ContextError("context.source_missing", f'Skills directory "{self._root}" does not exist.') from err
        found: list[RawSkill | Skill | Mapping[str, Any]] = []
        dirs = 0

        def visit(directory: str, depth: int) -> None:
            nonlocal dirs
            dirs += 1
            if dirs > MAX_DIRS:
                raise ContextError(
                    "context.source_too_large", f'More than {MAX_DIRS} directories under "{self._root}".'
                )
            entries = sorted(os.scandir(directory), key=lambda e: e.name)
            if directory != real_root and any(
                e.name == _SKILL_FILE and (e.is_file(follow_symlinks=False) or e.is_symlink()) for e in entries
            ):
                found.append(_read_skill_dir(real_root, directory))
                return  # a skill directory's subfolders are its resources
            if (directory != real_root and not self._recursive) or depth >= MAX_DEPTH:
                return
            for e in entries:
                if e.name.startswith(".") or e.name == "node_modules":
                    continue
                if e.is_dir(follow_symlinks=False):
                    visit(os.path.join(directory, e.name), depth + 1)

        visit(real_root, 0)
        return found

    def read_resource(self, skill: Skill, rel: str) -> str:
        """Read a resource file of a skill. ``rel`` is one of ``skill.resources``, already validated."""
        if not skill.location:
            raise ContextError("context.resource_unavailable", f'Skill "{skill.name}" has no directory.')
        directory = os.path.realpath(os.path.dirname(skill.location))
        real = os.path.realpath(os.path.join(directory, rel))
        if not _inside(directory, real):
            raise ContextError(
                "context.resource_outside_skill", f'Resource "{rel}" resolves outside skill "{skill.name}".'
            )
        if not os.path.isfile(real):
            raise ContextError("context.resource_unavailable", f'Resource "{rel}" is not a file.')
        if os.path.getsize(real) > MAX_FILE_BYTES:
            raise ContextError("context.resource_too_large", f'Resource "{rel}" is larger than 1 MiB.')
        return Path(real).read_text(encoding="utf-8", errors="replace")


def from_dir(
    root: str | Path, *, recursive: bool = False, shadowable: bool = False, optional: bool = False
) -> DirSource:
    """Skills from a directory on disk: ``<root>/<name>/SKILL.md``, plus optional ``agents/viewport.yaml`` and
    resources. ``recursive`` scans nested folders for SKILL.md (bounded: depth 6, 2,000 directories; default: direct
    children only), ``shadowable`` makes a duplicate name a warning, ``optional`` returns no skills instead of
    failing when the directory does not exist.

    ::

        skills = load_skills([from_dir("skills"), from_dir("vendor/skills", recursive=True)])
    """
    return DirSource(root, recursive=recursive, shadowable=shadowable, optional=optional)


def _read_skill_dir(real_root: str, directory: str) -> RawSkill:
    file = os.path.join(directory, _SKILL_FILE)
    real = os.path.realpath(file)
    if not _inside(real_root, real):
        raise ContextError(
            "context.symlink_outside_root", f'{file} is a symlink outside "{real_root}". Refusing to load it.'
        )
    if os.path.getsize(real) > MAX_FILE_BYTES:
        raise ContextError("context.skill_too_large", f"{file} is larger than 1 MiB.")
    text = Path(real).read_text(encoding="utf-8", errors="replace")
    sidecar_file = os.path.join(directory, *_SIDECAR)
    try:
        sidecar_text: str | None = Path(sidecar_file).read_text(encoding="utf-8", errors="replace")
    except OSError:
        sidecar_text = None
    resources: list[str] = []
    real_dir = os.path.realpath(directory)

    def walk(d: str, depth: int) -> None:
        if depth > MAX_DEPTH:
            return
        for e in sorted(os.scandir(d), key=lambda e: e.name):
            if e.name.startswith(".") or len(resources) >= MAX_RESOURCES:
                continue
            rel = os.path.relpath(os.path.join(d, e.name), directory).replace(os.sep, "/")
            if e.is_dir(follow_symlinks=False):
                walk(os.path.join(d, e.name), depth + 1)
            elif rel in (_SKILL_FILE, "agents/viewport.yaml"):
                continue
            elif e.is_file(follow_symlinks=False):
                resources.append(rel)
            elif e.is_symlink():
                # Listed only when it points at a regular file inside the skill directory.
                target = os.path.realpath(os.path.join(d, e.name))
                if _inside(real_dir, target) and os.path.isfile(target):
                    resources.append(rel)

    walk(directory, 0)
    return RawSkill(
        text=text,
        file=file,
        dir_name=os.path.basename(directory),
        resources=tuple(sorted(resources)),
        sidecar_text=sidecar_text,
        sidecar_file=sidecar_file if sidecar_text is not None else None,
    )
