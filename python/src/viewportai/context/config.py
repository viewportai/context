"""Configuration: explicit arguments > environment > ``pyproject.toml`` > defaults.

``[tool.viewport.context]`` in ``pyproject.toml`` and ``VIEWPORT_CONTEXT_{SKILLS,BUDGET,COUNTER,EXPOSE}`` configure
``load_skills()``. Paths in the file resolve relative to it.
"""

from __future__ import annotations

import os
import tomllib
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Final, Literal, TypedDict, cast

from viewportai.core import SpecError, SpecIssue, did_you_mean

from ._shapes import as_list
from .errors import ContextError, suggest

if TYPE_CHECKING:
    from viewportai.core import SinkLike

    from .events import ContextEventListener
    from .routers.router import Router, RouterFactory
    from .tokens.counter import CounterClients, CounterFactory, TokenCounter

__all__ = [
    "CONFIG_FILE",
    "ContextBudget",
    "Expose",
    "LoadedConfig",
    "ResolvedOptions",
    "SessionOptions",
    "defined",
    "env_config",
    "load_config",
    "to_budget",
    "validate_config",
]

Expose = Literal["auto", "bound", "deferred", "allowed"]
"""How unloaded tools reach the provider. ``auto`` lets each renderer pick its provider's best mode."""


def _is_str_list(v: object) -> bool:
    items = as_list(v)
    return items is not None and all(isinstance(x, str) for x in items)


def _is_count(n: object) -> bool:
    return isinstance(n, int) and not isinstance(n, bool) and n >= 0


@dataclass(frozen=True, slots=True)
class ContextBudget:
    """Input-token limits for one assembled request: core ``Budget.input_tokens`` plus per-section caps. Section ids:
    ``instructions``, ``catalog``, ``skills``, ``tools``, ``messages``, ``input``, or a custom section id.

    ::

        ContextBudget(input_tokens=16_000, sections={"catalog": 1_500, "skills": 6_000})
    """

    input_tokens: int | None = None
    sections: Mapping[str, int] | None = None

    def __post_init__(self) -> None:
        def bad(what: str) -> ContextError:
            return ContextError("context.budget_invalid", f"budget: {what} must be a non-negative integer.")

        if self.input_tokens is not None and not _is_count(self.input_tokens):
            raise bad("input_tokens")
        for sid, cap in (self.sections or {}).items():
            if not _is_count(cap):
                raise bad(f"sections.{sid}")

    def to_wire(self) -> dict[str, Any]:
        """The wire shape, snake_case: ``{"input_tokens": ..., "sections": {...}}`` with absent keys left out."""
        out: dict[str, Any] = {}
        if self.input_tokens is not None:
            out["input_tokens"] = self.input_tokens
        if self.sections is not None:
            out["sections"] = dict(self.sections)
        return out


def to_budget(b: int | ContextBudget | Mapping[str, Any] | None) -> ContextBudget | None:
    """A number, a wire mapping or a ``ContextBudget`` to a ``ContextBudget``. Validates every shape."""
    if b is None:
        return None
    if isinstance(b, ContextBudget):
        return b
    if isinstance(b, Mapping):
        return ContextBudget(input_tokens=b.get("input_tokens"), sections=b.get("sections"))
    if not _is_count(b):
        raise ContextError("context.budget_invalid", "budget: the token count must be a non-negative integer.")
    return ContextBudget(input_tokens=b)


class SessionOptions(TypedDict, total=False):
    """Settings a session uses. Registry values are defaults; ``skills.session(**options)`` overrides them for one
    conversation."""

    budget: int | ContextBudget | Mapping[str, Any]
    """A number means ``ContextBudget(input_tokens=n)``. Without a budget, prompts still report token counts."""
    counter: str | TokenCounter
    """A counter, or a registered name: ``estimate`` (default), ``tiktoken:o200k_base``, ``anthropic:<model>``..."""
    expose: Expose
    catalog: Literal["system", "tool"]
    """Where the skill catalog goes: the system prompt (default) or the ``load_skill`` tool description."""
    catalog_limit: int
    """Above this many loadable skills, the catalog switches to search mode. Default 64."""
    on_over_budget: Literal["reject", "evict"]
    """What a load that does not fit does: return ``over_budget`` (default) or evict older skills."""
    router: Router | str
    """A router, or a registered name (``keyword``, ``keyword:3``)."""
    always: Sequence[str]
    """Skills loaded into the static prefix of every session (in addition to ``loading: always``)."""
    required: Sequence[str]
    """Skills that are never evicted once loaded."""
    allow: Sequence[str]
    """If set, the grant: only these skills load, by any path (model, code, triggers, router, ``always``, restored
    state), and only if everything they require is in it too. A session or a ``configure``-d registry can only narrow
    the grant it derives from (intersection); ``extend`` can add only its own new skills."""
    resources: bool
    """Enable the ``read_skill_resource`` tool."""
    tool_name: str
    """Name of the loading tool. Default ``load_skill``."""
    instructions: str
    """Base instructions, first in the system prompt."""
    clients: CounterClients
    """Clients for remote counters named in ``counter`` (``anthropic:<model>``, ...)."""
    counters: Mapping[str, CounterFactory]
    """Counters registered by name for this registry (``counter="mine"``)."""
    routers: Mapping[str, RouterFactory]
    """Routers registered by name for this registry (``router="mine"``)."""
    sink: SinkLike
    """Deliver events here instead of the ambient sink."""
    on_event: ContextEventListener
    """Also call this for every event."""


@dataclass(frozen=True, slots=True)
class ResolvedOptions:
    """Session settings after defaults, config and environment are applied."""

    budget: ContextBudget | None
    counter: TokenCounter
    expose: Expose
    catalog: Literal["system", "tool"]
    catalog_limit: int
    on_over_budget: Literal["reject", "evict"]
    router: Router | None
    always: tuple[str, ...]
    required: tuple[str, ...]
    allow: tuple[str, ...] | None
    resources: bool
    tool_name: str
    instructions: str
    clients: CounterClients = field(default_factory=lambda: cast("CounterClients", {}))
    counters: Mapping[str, CounterFactory] = field(default_factory=dict[str, "CounterFactory"])
    routers: Mapping[str, RouterFactory] = field(default_factory=dict[str, "RouterFactory"])
    sink: SinkLike | None = None
    on_event: ContextEventListener | None = None


def defined(options: Mapping[str, Any]) -> dict[str, Any]:
    """Drop keys whose value is ``None``, so ``budget=None`` never overrides a default."""
    return {k: v for k, v in options.items() if v is not None}


# ---------------------------------------------------------------------------------------------- config file

CONFIG_FILE: Final = "pyproject.toml"
"""The file searched, in the project root, for ``[tool.viewport.context]``."""

_CONFIG_KEYS: Final[tuple[str, ...]] = (
    "skills",
    "discover",
    "budget",
    "counter",
    "expose",
    "catalog",
    "catalog_limit",
    "on_over_budget",
    "router",
    "always",
    "required",
    "allow",
    "resources",
    "tool_name",
    "instructions",
)

_ENUMS: Final[dict[str, tuple[str, ...]]] = {
    "expose": ("auto", "bound", "deferred", "allowed"),
    "catalog": ("system", "tool"),
    "on_over_budget": ("reject", "evict"),
    "discover": ("none", "agents"),
}


def validate_config(value: object, file: str) -> dict[str, Any]:
    """Validate a ``context`` config table. Raises one ``SpecError`` listing every problem."""
    issues: list[SpecIssue] = []

    def at(path: str, code: str, message: str, suggestion: str | None = None) -> None:
        issues.append(SpecIssue(path=path, code=code, message=message, file=file, suggestion=suggestion))

    if value is None:
        return {}
    if not isinstance(value, dict):
        at("context", "type", "context must be a table.")
        raise SpecError(issues, code="context.config_invalid", subject=file)
    c = cast("dict[str, Any]", value)
    for key in c:
        if key not in _CONFIG_KEYS:
            hint = did_you_mean(key, _CONFIG_KEYS)
            at(f"context.{key}", "unknown_key", f"unknown key.{suggest(hint)}", hint)
    for key, allowed in _ENUMS.items():
        if c.get(key) is not None and c[key] not in allowed:
            options = ", ".join('"' + a + '"' for a in allowed)
            at(f"context.{key}", "enum", f"must be one of {options}.")
    if c.get("catalog_limit") is not None and not _is_count(c["catalog_limit"]):
        at("context.catalog_limit", "type", "must be a non-negative integer.")
    for key in ("always", "required", "allow"):
        v = c.get(key)
        if v is not None and not _is_str_list(v):
            at(f"context.{key}", "type", "must be a list of skill names.")
    skills = c.get("skills")
    if skills is not None and not (isinstance(skills, str) or _is_str_list(skills)):
        at("context.skills", "type", "must be a directory or a list of directories.")
    if c.get("budget") is not None:
        try:
            to_budget(c["budget"])
        except ContextError as err:
            at("context.budget", "type", err.message)
    if issues:
        raise SpecError(issues, code="context.config_invalid", subject=file)
    return c


def env_config(env: Mapping[str, str] | None = None) -> dict[str, Any]:
    """Environment variables: ``VIEWPORT_CONTEXT_{SKILLS,BUDGET,COUNTER,EXPOSE}``. ``SKILLS`` is
    comma separated (colons appear in Windows paths)."""
    e = os.environ if env is None else env
    out: dict[str, Any] = {}
    budget = e.get("VIEWPORT_CONTEXT_BUDGET")
    if budget:
        try:
            n = int(budget)
        except ValueError:
            n = -1
        if n < 0:
            raise ContextError(
                "context.config_invalid", f'VIEWPORT_CONTEXT_BUDGET must be a non-negative integer, got "{budget}".'
            )
        out["budget"] = n
    if e.get("VIEWPORT_CONTEXT_COUNTER"):
        out["counter"] = e["VIEWPORT_CONTEXT_COUNTER"]
    expose = e.get("VIEWPORT_CONTEXT_EXPOSE")
    if expose:
        if expose not in _ENUMS["expose"]:
            raise ContextError(
                "context.config_invalid",
                f'VIEWPORT_CONTEXT_EXPOSE must be one of auto, bound, deferred, allowed; got "{expose}".',
            )
        out["expose"] = expose
    if e.get("VIEWPORT_CONTEXT_SKILLS"):
        out["skills"] = [s.strip() for s in e["VIEWPORT_CONTEXT_SKILLS"].split(",") if s.strip()]
    return out


@dataclass(frozen=True, slots=True)
class LoadedConfig:
    """What ``load_config`` found."""

    file: Path | None
    """Absolute path of the config file, if one was found."""
    context: dict[str, Any]
    """The validated table, with ``skills`` resolved relative to the config file."""


def load_config(*, cwd: str | Path | None = None, file: str | Path | None = None) -> LoadedConfig:
    """Find and load ``[tool.viewport.context]`` from ``pyproject.toml`` in ``cwd`` (default: the working directory),
    or from the given file. A missing default file or table is an empty config; a missing explicit file is an error.

    ::

        context = load_config().context
    """
    base = Path(cwd) if cwd is not None else Path.cwd()
    if file is not None:
        path = Path(os.path.abspath(base / file))
        if not path.is_file():
            raise ContextError("context.config_missing", f'Config file "{path}" does not exist.')
    else:
        path = base / CONFIG_FILE
        if not path.is_file():
            return LoadedConfig(None, {})
        path = Path(os.path.abspath(path))
    try:
        doc = tomllib.loads(path.read_text(encoding="utf-8"))
    except (OSError, tomllib.TOMLDecodeError, UnicodeDecodeError) as err:
        raise ContextError("context.config_unloadable", f"Could not load {path}: {err}") from err
    table: object = doc
    for part in ("tool", "viewport", "context"):
        table = cast("dict[str, object]", table).get(part) if isinstance(table, dict) else None
    context = validate_config(table, str(path))
    if context.get("skills") is not None:
        raw = context["skills"]
        listed = [raw] if isinstance(raw, str) else cast("list[str]", raw)
        context = {**context, "skills": [os.path.abspath(path.parent / s) for s in listed]}
    return LoadedConfig(path, context)
