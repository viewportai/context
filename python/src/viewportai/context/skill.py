"""Skills: the value type, SKILL.md parsing and the content hash.

A ``Skill`` is an immutable value pinned by a content ``hash``. ``parse_skill`` turns one SKILL.md (plus an optional
``agents/viewport.yaml`` sidecar) into a skill or into issues; it never raises for content problems, so the registry
can report every broken skill in one ``SpecError``.
"""

from __future__ import annotations

import hashlib
import json
import re
from collections.abc import Mapping, Sequence
from dataclasses import FrozenInstanceError, dataclass, field, replace
from typing import Any, Final, Literal, cast

from viewportai.core import SpecError, SpecIssue, jcs_digest
from viewportai.core.yaml import load_yaml

from ._shapes import as_list, as_map
from ._validate import issues_of, offset_source, validate_document
from .text import normalize_text, trim_ascii

__all__ = [
    "ALWAYS_PRIORITY",
    "CLAUDE_CODE_KEYS",
    "DEFAULT_PRIORITY",
    "SPEC_KEYS",
    "VIEWPORT_KEYS",
    "Loading",
    "ParseResult",
    "Skill",
    "Trigger",
    "define_skill",
    "parse_skill",
    "skill_hash",
]

Loading = Literal["always", "model", "router", "trigger", "manual"]
"""How a skill enters a session."""

Trigger = Mapping[str, Any]
"""A condition that loads a skill: ``{"input": <core Matcher>}`` on the user input, or ``{"tool_called": "name"}``
(a successful call), optionally with ``"result": <core Matcher>`` on the tool's return value."""

DEFAULT_PRIORITY: Final = 50
"""Priority of a skill that does not set one."""
ALWAYS_PRIORITY: Final = 90
"""Priority of a ``loading: always`` skill that does not set one."""

SPEC_KEYS: Final = ("name", "description", "license", "compatibility", "metadata", "allowed-tools")
"""The six Agent Skills frontmatter fields (agentskills.io/specification)."""

VIEWPORT_KEYS: Final = ("tools", "requires", "loading", "triggers", "priority", "budget", "version")
"""Viewport's additions to the Agent Skills frontmatter. They may also live in agents/viewport.yaml."""

CLAUDE_CODE_KEYS: Final = (
    "when_to_use",
    "argument-hint",
    "arguments",
    "disable-model-invocation",
    "user-invocable",
    "disallowed-tools",
    "model",
    "effort",
    "context",
    "agent",
    "background",
    "hooks",
    "paths",
    "shell",
)
"""Frontmatter keys documented by Claude Code (code.claude.com/docs/en/skills, 2026-11-25). Accepted, preserved."""

_HASHED_OPTIONAL: Final = ("budget", "version", "license", "compatibility", "allowed_tools")


class Skill:
    """One unit of capability: an immutable value whose ``hash`` pins its content. Defining one in code validates it
    like a SKILL.md file (raises ``SpecError``)::

        refunds = Skill(name="refunds", description="Refund orders.", tools=["issue_refund"])

    Wire keys are snake_case, so ``allowed_tools`` here is ``allowed-tools`` in SKILL.md.
    """

    __slots__ = (
        "__weakref__",
        "allowed_tools",
        "budget",
        "compatibility",
        "description",
        "extensions",
        "frontmatter_keys",
        "hash",
        "instructions",
        "license",
        "loading",
        "location",
        "metadata",
        "name",
        "priority",
        "requires",
        "resources",
        "scripts",
        "tools",
        "triggers",
        "version",
    )

    name: str
    description: str
    instructions: str
    """The SKILL.md body, normalized (LF, no trailing spaces, no leading or trailing blank lines)."""
    tools: tuple[str, ...]
    requires: tuple[str, ...]
    loading: Loading
    triggers: tuple[Trigger, ...]
    priority: int
    """0-100. Default 50, or 90 for ``loading: always``. Orders eviction and catalog degradation."""
    budget: int | None
    version: str | None
    license: str | None
    compatibility: str | None
    metadata: Mapping[str, str]
    allowed_tools: str | None
    resources: tuple[str, ...]
    """Files under the skill directory other than SKILL.md and agents/viewport.yaml, relative, sorted."""
    scripts: tuple[str, ...]
    """The subset of ``resources`` under scripts/. Listed, never executed."""
    location: str | None
    """Path of SKILL.md when loaded from disk."""
    extensions: Mapping[str, Mapping[str, Any]]
    """Keys from other clients (Claude Code) that were accepted and preserved, by client."""
    frontmatter_keys: tuple[str, ...]
    """Top-level keys written in the SKILL.md frontmatter, in file order (for ``lint --portable``). Not hashed."""
    hash: str
    """``sha256:`` digest of the content (everything except location, extensions, scripts and frontmatter_keys)."""

    def __init__(
        self,
        name: str,
        description: str,
        instructions: str = "",
        *,
        tools: Sequence[str] | None = None,
        requires: Sequence[str] | None = None,
        loading: Loading | None = None,
        triggers: Sequence[Trigger] | None = None,
        priority: int | None = None,
        budget: int | None = None,
        version: str | None = None,
        license: str | None = None,
        compatibility: str | None = None,
        metadata: Mapping[str, str] | None = None,
        allowed_tools: str | None = None,
        resources: Sequence[str] | None = None,
        location: str | None = None,
        extensions: Mapping[str, Mapping[str, Any]] | None = None,
        frontmatter_keys: Sequence[str] | None = None,
    ) -> None:
        doc: dict[str, Any] = {"name": name, "description": description}
        for key, value in (
            ("tools", None if tools is None else list(tools)),
            ("requires", None if requires is None else list(requires)),
            ("loading", loading),
            ("triggers", None if triggers is None else list(triggers)),
            ("priority", priority),
            ("budget", budget),
            ("version", version),
            ("license", license),
            ("compatibility", compatibility),
            ("metadata", None if metadata is None else dict(metadata)),
            ("allowed-tools", allowed_tools),
        ):
            if value is not None:
                doc[key] = value
        validate_document("context/skill/v1", doc, file=location or f'skill "{name}"')
        self._fill(
            name=name,
            description=description,
            instructions=instructions,
            tools=tools,
            requires=requires,
            loading=loading,
            triggers=triggers,
            priority=priority,
            budget=budget,
            version=version,
            license=license,
            compatibility=compatibility,
            metadata=metadata,
            allowed_tools=allowed_tools,
            resources=resources,
            location=location,
            extensions=extensions,
            frontmatter_keys=frontmatter_keys,
        )

    def _fill(
        self,
        *,
        name: str,
        description: str,
        instructions: str,
        tools: Sequence[str] | None,
        requires: Sequence[str] | None,
        loading: Loading | None,
        triggers: Sequence[Trigger] | None,
        priority: int | None,
        budget: int | None,
        version: str | None,
        license: str | None,
        compatibility: str | None,
        metadata: Mapping[str, str] | None,
        allowed_tools: str | None,
        resources: Sequence[str] | None,
        location: str | None,
        extensions: Mapping[str, Mapping[str, Any]] | None,
        frontmatter_keys: Sequence[str] | None,
    ) -> None:
        res = tuple(sorted(resources or ()))
        kind: Loading = loading or "model"
        values: dict[str, Any] = {
            "name": name,
            "description": trim_ascii(description),
            "instructions": normalize_text(instructions),
            "tools": tuple(tools or ()),
            "requires": tuple(requires or ()),
            "loading": kind,
            "triggers": tuple(triggers or ()),
            "priority": priority
            if priority is not None
            else (ALWAYS_PRIORITY if kind == "always" else DEFAULT_PRIORITY),
            "budget": budget,
            "version": version,
            "license": license,
            "compatibility": compatibility,
            "metadata": dict(metadata or {}),
            "allowed_tools": allowed_tools,
            "resources": res,
            "scripts": tuple(r for r in res if r.startswith("scripts/")),
            "location": location,
            "extensions": {k: dict(v) for k, v in (extensions or {}).items()},
            "frontmatter_keys": tuple(frontmatter_keys or ()),
        }
        for key, value in values.items():
            object.__setattr__(self, key, value)
        object.__setattr__(self, "hash", skill_hash(self.to_dict(hashed=True)))

    @classmethod
    def from_parsed(cls, **init: Any) -> Skill:  # noqa: ANN401 - the same keywords as __init__, already validated
        skill = object.__new__(cls)
        init.setdefault("instructions", "")
        for key in (
            "tools",
            "requires",
            "loading",
            "triggers",
            "priority",
            "budget",
            "version",
            "license",
            "compatibility",
            "metadata",
            "allowed_tools",
            "resources",
            "location",
            "extensions",
            "frontmatter_keys",
        ):
            init.setdefault(key, None)
        skill._fill(**init)
        return skill

    def __setattr__(self, name: str, value: object) -> None:
        raise FrozenInstanceError(f"cannot assign to field {name!r}: a Skill is immutable")

    def __delattr__(self, name: str) -> None:
        raise FrozenInstanceError(f"cannot delete field {name!r}: a Skill is immutable")

    def to_dict(self, *, hashed: bool = False) -> dict[str, Any]:
        """The wire shape (snake_case, absent optional fields left out). ``hashed=True`` returns only what the
        content hash covers."""
        out: dict[str, Any] = {
            "name": self.name,
            "description": self.description,
            "instructions": self.instructions,
            "tools": list(self.tools),
            "requires": list(self.requires),
            "loading": self.loading,
            "triggers": [dict(t) for t in self.triggers],
            "priority": self.priority,
            "metadata": dict(self.metadata),
            "resources": list(self.resources),
        }
        for key in _HASHED_OPTIONAL:
            value = getattr(self, key)
            if value is not None:
                out[key] = value
        if hashed:
            return out
        out["scripts"] = list(self.scripts)
        out["extensions"] = {k: dict(v) for k, v in self.extensions.items()}
        out["frontmatter_keys"] = list(self.frontmatter_keys)
        if self.location is not None:
            out["location"] = self.location
        out["hash"] = self.hash
        return out

    def __eq__(self, other: object) -> bool:
        return isinstance(other, Skill) and self.to_dict() == other.to_dict()

    def __hash__(self) -> int:
        return hash(self.hash)

    def __repr__(self) -> str:
        return f"Skill(name={self.name!r}, hash={self.hash[:19]!r})"


define_skill = Skill
"""``define_skill(...)`` is ``Skill(...)``: the name TypeScript uses."""


def skill_hash(content: Mapping[str, Any]) -> str:
    """The content hash: ``jcs_digest`` (RFC 8785) of every field except ``location``, ``extensions``, ``scripts``
    (derived from resources) and ``frontmatter_keys``, so the same skill moved between folders, or between
    frontmatter and sidecar, keeps its hash and its cached prompt prefix."""
    skip = {"location", "extensions", "scripts", "frontmatter_keys", "hash"}
    hashed = {k: v for k, v in content.items() if k not in skip}
    if _plain_for_json(hashed):
        # Fast path: for ASCII keys, no floats and no lone surrogates, RFC 8785 is exactly compact JSON with sorted
        # keys and unescaped Unicode, which the C encoder produces ~20x faster than the pure-Python canonicalizer.
        text = json.dumps(hashed, sort_keys=True, ensure_ascii=False, separators=(",", ":"))
        return f"sha256:{hashlib.sha256(text.encode('utf-8')).hexdigest()}"
    return jcs_digest(hashed)


def _plain_for_json(value: object) -> bool:
    """True when ``value`` is made only of str, int, bool, None, lists and dicts with ASCII keys (no floats), and no
    string holds a lone surrogate, so the fast hash equals the canonical one."""
    if isinstance(value, str):
        return value.isascii() or not any(0xD800 <= ord(c) <= 0xDFFF for c in value)
    if isinstance(value, (bool, int)) or value is None:
        return True
    if isinstance(value, (list, tuple)):
        return all(_plain_for_json(v) for v in cast("Sequence[object]", value))
    if isinstance(value, Mapping):
        items = cast("Mapping[object, object]", value).items()
        return all(isinstance(k, str) and k.isascii() and _plain_for_json(v) for k, v in items)
    return False


@dataclass(frozen=True, slots=True)
class ParseResult:
    """The outcome of ``parse_skill``. ``skill`` is set when there are no issues."""

    skill: Skill | None = None
    issues: list[SpecIssue] = field(default_factory=list[SpecIssue])
    warnings: list[SpecIssue] = field(default_factory=list[SpecIssue])


_FRONTMATTER: Final = re.compile(r"﻿?---[ \t]*\r?\n(?:(.*?)\r?\n)?---[ \t]*(?:\r?\n|\Z)", re.DOTALL)
"""``---`` line, YAML (possibly empty), ``---`` line. A UTF-8 BOM before the first ``---`` is allowed."""


MAX_YAML_CHARS: Final = 65_536
"""Largest frontmatter or sidecar accepted, in UTF-16 code units (real ones are a few hundred bytes)."""
MAX_YAML_DEPTH: Final = 64
"""Deepest flow nesting (``[`` / ``{``) accepted. Real frontmatter nests a few levels; parsers slow down past this."""


def _utf16_length(text: str) -> int:
    return len(text) + sum(1 for c in text if ord(c) > 0xFFFF)


def yaml_guard(text: str, what: str) -> tuple[str, str] | None:
    """The size limit, checked before parsing (core's own caps bound the parse itself). The size counts UTF-16 code
    units like JavaScript's ``string.length``. Same rule as TypeScript. Returns ``(code, message)`` or ``None``."""
    if _utf16_length(text) > MAX_YAML_CHARS:
        return "context.yaml_too_large", f"{what} is larger than {MAX_YAML_CHARS} characters."
    return None


def too_deep(value: object) -> list[str | int] | None:
    """The path of the first value nested deeper than ``MAX_YAML_DEPTH`` containers (the root mapping is level 1),
    measured on what core parsed, so brackets inside quoted values or comments are text and never count. Iterative,
    so the walk itself cannot overflow the stack. Same rule as TypeScript."""
    stack: list[tuple[object, list[str | int], int]] = [(value, [], 0)]
    while stack:
        v, path, depth = stack.pop()
        mapping, sequence = as_map(v), as_list(v)
        if mapping is not None:
            items: list[tuple[str | int, object]] = [(str(k), x) for k, x in mapping.items()]
        elif sequence is not None:
            items = list(enumerate(sequence))
        else:
            continue
        if depth + 1 > MAX_YAML_DEPTH:
            return path
        for k, x in reversed(items):
            stack.append((x, [*path, k], depth + 1))
    return None


def _root_key(issue: SpecIssue) -> str:
    """The top-level key an issue is about (``tools`` for ``tools[0]``, the missing key for ``required``)."""
    m = re.match(r"[^.\[]*", issue.path)
    return m.group(0) if m else ""


def parse_skill(
    text: str,
    *,
    file: str | None = None,
    dir_name: str | None = None,
    sidecar_text: str | None = None,
    sidecar_file: str | None = None,
    resources: Sequence[str] | None = None,
    strict: bool = True,
) -> ParseResult:
    """Parse one SKILL.md (plus its optional sidecar). Never raises for content problems: returns issues, so the
    registry can report every broken skill in one ``SpecError``. Issue lines are 1-based lines of SKILL.md.

    Strict (default) collects every problem as an issue. Lenient (``strict=False``) follows the agentskills.io client
    guide for third-party folders: a skill without a usable name or description, or with unreadable YAML, is skipped
    with a warning; any other problem is a warning and the offending key is ignored.

    ::

        result = parse_skill(text, file="skills/refunds/SKILL.md", dir_name="refunds")
    """
    issues: list[SpecIssue] = []
    warnings: list[SpecIssue] = []

    def at(path: str, code: str, message: str, line: int | None = None, f: str | None = file) -> SpecIssue:
        return SpecIssue(path=path, code=code, message=message, file=f, line=line)

    def skip() -> ParseResult:
        return ParseResult(None, issues, warnings) if strict else ParseResult(None, [], [*warnings, *issues])

    m = _FRONTMATTER.match(text)
    if m is None:
        issues.append(
            at("", "context.frontmatter_missing", "SKILL.md must start with YAML frontmatter between --- lines.", 1)
        )
        return skip()
    body = text[m.end() :]

    guard = yaml_guard(m.group(1) or "", "Frontmatter")
    if guard is not None:
        issues.append(at("", guard[0], guard[1], 2))
        return skip()
    try:
        doc = load_yaml(m.group(1) or "", file=file)
    except SpecError as err:
        # core's load_yaml reports lines within the frontmatter; +1 maps them to SKILL.md (the opening --- line).
        issues.extend(replace(i, line=i.line + 1) if i.line is not None else i for i in err.issues)
        return skip()
    deep = too_deep(doc.value)
    if deep is not None:
        # +1: frontmatter lines start after the opening --- line of SKILL.md.
        pos = doc.locate(deep, "value")
        line = (pos.line if pos is not None else 1) + 1
        issues.append(at("", "context.yaml_too_deep", f"Frontmatter nests deeper than {MAX_YAML_DEPTH} levels.", line))
        return skip()
    fm = doc.value
    if not isinstance(fm, dict):
        issues.append(at("", "context.frontmatter_invalid", "Frontmatter must be a YAML mapping.", 2))
        return skip()
    front: dict[str, Any] = dict(cast("dict[str, Any]", fm))
    frontmatter_keys = list(front)
    source = offset_source(doc, 1)

    def line_of(key: str) -> int | None:
        pos = source.locate([key], "key")
        return pos.line if pos is not None else None

    # Keys from Claude Code: accepted and preserved; disable-model-invocation maps to loading: manual.
    claude: dict[str, Any] = {}
    for key in CLAUDE_CODE_KEYS:
        if key in front:
            claude[key] = front.pop(key)

    # Sidecar fields. A key in both places is an error.
    sidecar: dict[str, Any] = {}
    soft: list[SpecIssue] = []  # problems lenient mode may survive by ignoring a key
    if sidecar_text is not None:
        side = None
        side_guard = yaml_guard(sidecar_text, "agents/viewport.yaml")
        if side_guard is not None:
            soft.append(at("", side_guard[0], side_guard[1], None, sidecar_file))
        else:
            try:
                side = load_yaml(sidecar_text, file=sidecar_file)
            except SpecError as err:
                soft.extend(err.issues)
            if side is not None and (deep_side := too_deep(side.value)) is not None:
                pos = side.locate(deep_side, "value")
                side = None
                soft.append(
                    at(
                        "",
                        "context.yaml_too_deep",
                        f"agents/viewport.yaml nests deeper than {MAX_YAML_DEPTH} levels.",
                        pos.line if pos is not None else 1,
                        sidecar_file,
                    )
                )
        v = side.value if side is not None else None
        if side is not None and v is not None:
            if not isinstance(v, dict):
                soft.append(
                    at("", "context.sidecar_invalid", "agents/viewport.yaml must be a mapping.", 1, sidecar_file)
                )
            else:
                side_map = cast("dict[str, Any]", v)
                side_issues = issues_of("context/skill-sidecar/v1", side_map, source=side)
                soft.extend(side_issues)
                bad_keys = {_root_key(i) for i in side_issues}
                sidecar = {k: val for k, val in side_map.items() if strict or k not in bad_keys}
                for key in side_map:
                    if key in front:
                        soft.append(
                            at(
                                key,
                                "context.field_conflict",
                                f'"{key}" is set in both the frontmatter and agents/viewport.yaml. Keep one.',
                                line_of(key),
                            )
                        )
                        sidecar.pop(key, None)

    for i in issues_of("context/skill/v1", front, source=source):
        key = _root_key(i)
        # A skill is unusable without a valid name and description; lenient mode skips it, strict mode fails.
        if key in ("name", "description") or i.code == "required":
            issues.append(i)
        else:
            soft.append(i)
            if not strict:
                front.pop(key, None)

    name = front.get("name")
    if isinstance(name, str) and dir_name is not None and name != dir_name:
        soft.append(
            at(
                "name",
                "context.name_mismatch",
                f'name "{name}" must equal its directory name "{dir_name}".',
                line_of("name"),
            )
        )
    if strict:
        issues.extend(soft)
    else:
        warnings.extend(soft)
    if issues:
        return skip()

    merged = {**front, **sidecar}
    loading = merged.get("loading")
    if loading is None and claude.get("disable-model-invocation") is True:
        loading = "manual"
    skill = Skill.from_parsed(
        name=front["name"],
        description=front["description"],
        instructions=body,
        tools=merged.get("tools"),
        requires=merged.get("requires"),
        loading=loading,
        triggers=merged.get("triggers"),
        priority=merged.get("priority"),
        budget=merged.get("budget"),
        version=merged.get("version"),
        license=front.get("license"),
        compatibility=front.get("compatibility"),
        metadata=front.get("metadata"),
        allowed_tools=front.get("allowed-tools"),
        resources=resources,
        location=file,
        extensions={"claude_code": claude} if claude else None,
        frontmatter_keys=frontmatter_keys,
    )
    return ParseResult(skill, issues, warnings)
