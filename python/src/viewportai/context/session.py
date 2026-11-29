"""Sessions: one conversation's view of a registry. Which skills are loaded, which tools are bound, the next prompt."""

from __future__ import annotations

import inspect
import json
import re
import threading
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final, Literal, NotRequired, TypedDict, Unpack, cast
from weakref import WeakKeyDictionary

from viewportai.core import (
    CompiledMatcher,
    ErrorInfo,
    SinkLike,
    SpecError,
    Tool,
    ToolContext,
    ToolMiddleware,
    compile_matcher,
    did_you_mean,
    to_error_info,
    wrap_tool,
)

from ._validate import issues_of
from .catalog import catalog_usage, render_catalog, search_usage
from .errors import ContextError, SkillNotFound, ToolNotLoaded, fmt, suggest
from .events import LoadStatus, Via, publish, skill_load_event, skill_unload_event
from .prompt import ExtraSection, Prompt, build_prompt
from .routers.keyword import rank
from .text import normalize_text, truncate_text
from .tokens.counter import ToolSchema, count_tool, tool_text
from .tools import (
    RESOURCE_TOOL,
    SEARCH_TOOL,
    LoadResult,
    load_result_text,
    load_skill_schema,
    read_resource_schema,
    search_skills_schema,
    skill_block,
    skill_section,
)
from .transcript import CallEvent, InputEvent, transcript_events

if TYPE_CHECKING:
    from collections.abc import Awaitable, Mapping, Sequence

    from .config import ResolvedOptions, SessionOptions
    from .registry import SkillRegistry
    from .skill import Skill

__all__ = [
    "RESOURCE_CAP",
    "LoadedEntry",
    "LoadedSkill",
    "Placement",
    "Session",
    "SessionState",
    "SessionStateEntry",
    "ToolResult",
    "is_resource_path",
    "session_texts",
]

Placement = Literal["static", "session", "transcript"]
"""Where a loaded skill's content lives: the static system prefix (``always`` skills and their dependencies), the
``session`` tier of the system prompt (router, trigger and code loads), or the conversation (model loads)."""

RESOURCE_CAP: Final = 8_000
"""Default cap, in tokens, for one ``read_skill_resource`` result. Override with ``budget.sections["resources"]``."""

_EVICTABLE: Final[frozenset[str]] = frozenset({"model"})
"""Only model loads give way under budget pressure: a router or trigger load is policy and is never evicted."""
_RESULT_SLOT: Final = "viewportai.context.result"


class SessionStateEntry(TypedDict):
    """One persisted load. ``tier`` and ``turn`` may be absent in state from other writers; restore fills them in."""

    name: str
    hash: str
    via: Via
    tier: NotRequired[Literal["session", "transcript"]]
    turn: NotRequired[int]


class SentEntry(TypedDict):
    """Skill instructions already sent in the transcript, by name and the content digest that was sent."""

    name: str
    hash: str


class SessionState(TypedDict):
    """The persistable state of a session (``context/session-state/v1``). JSON safe."""

    v: Literal[1]
    loaded: list[SessionStateEntry]
    """Skills loaded after session start, in load order. Static (``always``) skills are not listed."""
    registry: NotRequired[str]
    """``registry.digest`` when the state was taken."""
    called: NotRequired[list[str]]
    """Tools called so far, for ``tool_called`` triggers."""
    sent: NotRequired[list[SentEntry]]
    """Model-loaded skills whose instructions are already in the transcript but which were since evicted or unloaded.
    They stay counted against the budget: the conversation still holds them."""


@dataclass(frozen=True, slots=True)
class LoadedEntry:
    """One loaded skill as persisted: name, pinned content hash, how and when it was loaded."""

    name: str
    hash: str
    via: Via
    tier: Placement
    turn: int
    """Number of distinct user inputs the session had seen when the skill loaded (0 before the first)."""


@dataclass(frozen=True, slots=True)
class _Entry:
    name: str
    hash: str
    via: Via
    tier: Placement
    turn: int
    tokens: int


@dataclass(frozen=True, eq=False)
class LoadedSkill:
    """A loaded skill. It compares equal to its name (``session.loaded == ["refunds"]``) and ``str()`` is its name;
    use ``"refunds" in session`` for membership."""

    name: str
    hash: str
    via: Via
    tier: Placement
    turn: int
    skill: Skill
    tokens: int
    """Tokens of the skill's content as placed (its ``<skill>`` section or ``<skill_content>`` block)."""

    def __eq__(self, other: object) -> bool:
        if isinstance(other, str):
            return self.name == other
        if isinstance(other, LoadedSkill):
            return (self.name, self.hash, self.via, self.tier, self.turn, self.tokens) == (
                other.name,
                other.hash,
                other.via,
                other.tier,
                other.turn,
                other.tokens,
            )
        return NotImplemented

    def __hash__(self) -> int:
        return hash(self.name)

    def __str__(self) -> str:
        return self.name

    def __repr__(self) -> str:
        return f"LoadedSkill({self.name!r}, via={self.via!r}, tier={self.tier!r})"


@dataclass(frozen=True, slots=True)
class ToolResult:
    """The result of ``session.call``. A value, never an exception, for anything the model can cause."""

    ok: bool
    content: str
    """What to send back to the model."""
    refused: bool = False
    """True when the guard refused the call because no skill binding the tool is loaded."""
    value: Any = None
    """The tool's raw return value, for tools that succeeded."""
    error: ErrorInfo | None = None
    """Core ``ErrorInfo``: ``type`` is the error code or class, plus ``message``."""
    load: LoadResult | None = None
    """Present for ``load_skill`` calls."""

    def to_dict(self) -> dict[str, Any]:
        """The wire shape, without ``value``."""
        out: dict[str, Any] = {"ok": self.ok, "content": self.content, "refused": self.refused}
        if self.error is not None:
            out["error"] = {"type": self.error.type, "message": self.error.message}
        if self.load is not None:
            out["load"] = self.load.to_dict()
        return out


@dataclass(slots=True)
class _Plan:
    """Everything about a session that does not change as skills load. Shared by sessions of one registry object."""

    statics: list[_Entry]
    static_set: frozenset[str]
    loadable: list[Skill]
    loadable_set: frozenset[str]
    routable: list[Skill]
    """Skills a router may pick: ``router`` and ``model`` skills inside the grant, with loadable dependencies."""
    search_mode: bool
    builtins: list[ToolSchema]
    catalog: str | None
    """Catalog section text at full detail; ``None`` when there is no catalog section."""
    catalog_floor: int
    """Catalog tokens with every entry at name level: the least the catalog can cost."""
    instructions: str
    instructions_tokens: int
    static_skill_tokens: int
    bindable: list[str]
    granted: frozenset[str]
    """Skills inside the grant with everything they require: the only skills any path can load in this session."""
    """Tools bound by at least one skill, sorted."""
    trigger_skills: list[Skill]
    builtin_tokens: dict[str, int]
    registry: SkillRegistry
    static_digests: dict[str, str] = field(default_factory=dict[str, str])
    chain_digests: dict[str, str] = field(default_factory=dict[str, str])

    def tool_tokens(self, name: str) -> int:
        if name in self.builtin_tokens:
            return self.builtin_tokens[name]
        return self.registry.tool_tokens(name, self.registry.options.counter)


@dataclass(frozen=True, slots=True)
class _Derived:
    """State-dependent values, recomputed once per change."""

    visible: list[str]
    visible_set: frozenset[str]
    tools_tokens: int
    content_tokens: int


@dataclass(frozen=True, slots=True)
class SessionView:
    """What the prompt builder reads from a session."""

    plan: _Plan
    entries: list[_Entry]
    derived: _Derived
    sent_tokens: int = 0
    """Tokens of skill instructions still in the transcript after their skill was evicted or unloaded."""


@dataclass(frozen=True, slots=True)
class _Usage:
    total: int
    skills: int
    tools: int
    derived: _Derived


class _Slot:
    """Carries the structured result of a built-in tool call out of its ``execute``."""

    __slots__ = ("applied", "events", "result")

    def __init__(self) -> None:
        self.result: ToolResult | None = None
        self.applied: ToolResult | None = None
        """A load ``dispatch`` already applied; ``execute`` returns it instead of loading again."""
        self.events: list[Any] = []
        """That load's events, published inside core's recording so they keep the call as their parent."""


_PLANS: WeakKeyDictionary[SkillRegistry, _Plan] = WeakKeyDictionary()
_MATCHERS: WeakKeyDictionary[Skill, list[CompiledMatcher]] = WeakKeyDictionary()
_GUARDED: WeakKeyDictionary[Tool[Any], Session] = WeakKeyDictionary()
_RECORDED: WeakKeyDictionary[Tool[Any], Tool[Any]] = WeakKeyDictionary()


def _recorded_once(tool: Tool[Any]) -> Tool[Any]:
    """A tool recorded by core once per tool object, so a session rebuild (adapters rebuild one on every step) never
    repeats per-tool setup, and every tenant registry built with ``extend`` shares the pack's recorded tools. Keyed by
    the immutable tool object: nothing per-session or per-tenant is cached."""
    r = _RECORDED.get(tool)
    if r is None:
        r = wrap_tool(tool)
        _RECORDED[tool] = r
    return r


def _fail(kind: str, message: str) -> ToolResult:
    return ToolResult(ok=False, content=message, error=ErrorInfo(type=kind, message=message))


def _model_may_load(s: Skill, o: ResolvedOptions) -> bool:
    """The model may load only ``loading: model`` skills inside ``allow``: a ``router`` or ``trigger`` skill is a gate
    the model cannot open by naming it. Code loads check ``allow`` on their own."""
    return s.loading == "model" and (o.allow is None or s.name in o.allow)


def _dependency_may_load(s: Skill, o: ResolvedOptions) -> bool:
    """A dependency loads through the skill that requires it, so it must be a skill the model could load itself: a
    ``model`` skill inside ``allow`` (static skills are already loaded). A ``router``, ``trigger`` or ``manual``
    dependency would let a model load open a gate."""
    return s.loading == "model" and (o.allow is None or s.name in o.allow)


def _json_default(value: object) -> object:
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        return dump(mode="json")
    return str(value)


def _content_of(value: object) -> str:
    if isinstance(value, str):
        return value
    try:
        return json.dumps(value, separators=(",", ":"), ensure_ascii=False, default=_json_default)
    except (TypeError, ValueError):
        return str(value)


_WINDOWS_DRIVE: Final = re.compile(r"^[A-Za-z]:")


def is_resource_path(p: str) -> bool:
    """A resource path as listed: relative, ``/``-separated, no empty, ``.`` or ``..`` segments, no backslashes, no
    NUL, no drive letter. Listing membership is checked after this, and the source confines the resolved file
    again."""
    if p == "" or "\0" in p or "\\" in p or p.startswith("/") or _WINDOWS_DRIVE.match(p):
        return False
    return all(seg not in ("", ".", "..") for seg in p.split("/"))


def _matchers_of(s: Skill) -> list[CompiledMatcher]:
    m = _MATCHERS.get(s)
    if m is None:
        m = [compile_matcher(t["input"], at=f"triggers[{i}].input") for i, t in enumerate(s.triggers) if "input" in t]
        _MATCHERS[s] = m
    return m


_RESULT_MATCHERS: WeakKeyDictionary[Skill, list[tuple[str, CompiledMatcher | None]]] = WeakKeyDictionary()


def _result_matchers_of(s: Skill) -> list[tuple[str, CompiledMatcher | None]]:
    """A skill's tool_called triggers, with their ``result`` matchers compiled once."""
    m = _RESULT_MATCHERS.get(s)
    if m is None:
        m = [
            (
                str(t["tool_called"]),
                compile_matcher(t["result"], at=f"triggers[{i}].result") if "result" in t else None,
            )
            for i, t in enumerate(s.triggers)
            if "tool_called" in t
        ]
        _RESULT_MATCHERS[s] = m
    return m


def _plan_for(registry: SkillRegistry) -> _Plan:
    hit = _PLANS.get(registry)
    if hit is not None:
        return hit
    o = registry.options
    counter = o.counter
    count = counter.count

    # Static skills: `always` by priority desc then name, each preceded by its dependencies. `allow` is the grant: a
    # skill marked `loading: always` loads only when it and everything it requires are inside it.
    def granted_name(n: str) -> bool:
        return o.allow is None or n in o.allow

    granted = frozenset(s.name for s in registry if all(granted_name(d) for d in registry.closure(s.name)))
    marked = [s.name for s in registry if s.loading == "always" and s.name not in o.always]
    always = sorted(
        (n for n in (*o.always, *marked) if all(granted_name(d) for d in registry.closure(n))),
        key=lambda n: (-registry.get(n).priority, n),
    )
    statics: list[_Entry] = []
    static_set: set[str] = set()
    for name in always:
        for n in registry.closure(name):
            if n in static_set:
                continue
            static_set.add(n)
            s = registry.get(n)
            statics.append(
                _Entry(n, s.hash, "always" if n == name else "requires", "static", 0, count(skill_section(s)))
            )

    # The model loads only `loading: model` skills; a router picks `router` and `model` skills; triggers fire only
    # their own skills. Dependencies load through the skill that requires them, so they must be granted `model` skills.
    def deps_ok(s: Skill) -> bool:
        return all(
            n == s.name or n in static_set or _dependency_may_load(registry.get(n), o) for n in registry.closure(s.name)
        )

    loadable = [s for s in registry if s.name not in static_set and _model_may_load(s, o) and deps_ok(s)]
    routable = [
        s
        for s in registry
        if s.name not in static_set
        and s.loading in ("router", "model")
        and (o.allow is None or s.name in o.allow)
        and deps_ok(s)
    ]
    search_mode = len(loadable) > o.catalog_limit
    builtins: list[ToolSchema] = []
    if loadable:
        names = None if search_mode else [s.name for s in loadable]
        in_tool = render_catalog(loadable) if o.catalog == "tool" and not search_mode else None
        builtins.append(load_skill_schema(o.tool_name, names, in_tool))
        if search_mode:
            builtins.append(search_skills_schema(o.tool_name))
    if o.resources:
        builtins.append(read_resource_schema())

    catalog: str | None = None
    catalog_floor = 0
    if loadable:
        if search_mode:
            catalog = search_usage(len(loadable), o.tool_name)
        elif o.catalog == "system":
            catalog = f"{render_catalog(loadable)}\n{catalog_usage(o.tool_name)}"
        if catalog is not None:
            catalog_floor = (
                count(catalog)
                if search_mode
                else count(
                    f"{render_catalog(loadable, {s.name: 'name' for s in loadable})}\n{catalog_usage(o.tool_name)}"
                )
            )
    instructions = normalize_text(o.instructions)
    plan = _Plan(
        statics=statics,
        static_set=frozenset(static_set),
        loadable=loadable,
        loadable_set=frozenset(s.name for s in loadable),
        routable=routable,
        search_mode=search_mode,
        builtins=builtins,
        catalog=catalog,
        catalog_floor=catalog_floor,
        instructions=instructions,
        instructions_tokens=count(instructions) if instructions else 0,
        static_skill_tokens=sum(e.tokens for e in statics),
        # Only tools a granted skill binds are declared to the provider, so a skill outside `allow` leaks nothing.
        bindable=sorted(n for n in registry.tools if any(s in granted for s in registry.owners_of(n))),
        granted=granted,
        trigger_skills=[
            s
            for s in registry
            if s.loading == "trigger" and all(n in static_set or granted_name(n) for n in registry.closure(s.name))
        ],
        builtin_tokens={b["name"]: count_tool(counter, b) for b in builtins},
        registry=registry,
    )
    _PLANS[registry] = plan
    return plan


def session_texts(registry: SkillRegistry) -> list[str]:
    """Texts a default session of this registry counts (instructions, catalog, built-in tool definitions), for warming
    remote counters. The plan built to find them is discarded, so it is rebuilt with warm counts."""
    plan = _plan_for(registry)
    _PLANS.pop(registry, None)
    return [t for t in (plan.instructions, plan.catalog or "", *(tool_text(b) for b in plan.builtins)) if t]


class Session:
    """One conversation's view of a registry: which skills are loaded, which tools are bound, and the next prompt.
    Cheap to create. Never share one between conversations; adapters build one per run. State changes are guarded
    by a lock, so one session may be used from several threads.

    ::

        session = skills.session()
        await session.call("load_skill", name="refunds")
        session.prompt("My order arrived damaged.").tool_names  # ["load_skill", "lookup_order", "issue_refund"]
    """

    registry: SkillRegistry
    """The registry this session reads (with this session's option overrides applied)."""
    options: ResolvedOptions
    """Resolved options."""

    def __init__(
        self,
        registry: SkillRegistry,
        *,
        state: Mapping[str, Any] | None = None,
        messages: Sequence[object] | None = None,
        **overrides: Unpack[SessionOptions],
    ) -> None:
        self._lock = threading.RLock()
        changed = any(v is not None for v in overrides.values())
        self.registry = registry.configure(**overrides) if changed else registry
        self.options = self.registry.options
        self._plan = _plan_for(self.registry)
        self._entries: list[_Entry] = []
        self._sent: list[_Entry] = []
        self._held: list[Any] | None = None
        """Events of a load applied early in ``dispatch``, published later inside core's recording of the call."""
        """Transcript-tier entries no longer loaded: their instructions were sent and stay in the conversation."""
        self._names: set[str] = {e.name for e in self._plan.statics}
        self._called: dict[str, None] = {}
        self._replayed: set[str] = set()
        self._inputs: set[str] = set()
        self._missing: list[str] = []
        self._rejected: list[str] = []
        # Tools made callable by a model load in the current step, with the skill that bound them (see next_step).
        self._pending: dict[str, str] = {}
        self._turn = 0
        self._version = 0
        self._derived: tuple[int, _Derived] | None = None
        self._tools: tuple[list[Tool[Any]], dict[str, Tool[Any]]] | None = None
        self.guard: ToolMiddleware = self._make_guard()
        """The binding guard, a core ``ToolMiddleware``: a call to a registry tool none of whose skills is loaded
        raises ``ToolNotLoaded`` and never runs. Tools the registry does not know pass through. Apply it with core's
        ``wrap_tool`` so a refused call is still recorded as a ``tool_call`` with an error; it composes with HITL in
        any order::

            guarded = wrap_tool(my_tool, session.guard)
        """
        if state is not None:
            self._restore(state)
        if messages is not None:
            self.sync(messages)

    # ------------------------------------------------------------------------------------------------ reading

    @property
    def loaded(self) -> list[LoadedSkill]:
        """Loaded skills: static (``always``) first, then in load order."""
        with self._lock:
            return [
                LoadedSkill(e.name, e.hash, e.via, e.tier, e.turn, self.registry.get(e.name), e.tokens)
                for e in [*self._plan.statics, *self._entries]
            ]

    @property
    def loaded_names(self) -> list[str]:
        """Names of loaded skills, in the order of ``loaded``."""
        with self._lock:
            return [e.name for e in [*self._plan.statics, *self._entries]]

    def has(self, name: str) -> bool:
        """True if the skill is loaded."""
        return name in self._names

    def __contains__(self, name: object) -> bool:
        return name in self._names

    @property
    def granted(self) -> list[str]:
        """Skills this session may load by any path (model, code, triggers, router), sorted: inside ``allow`` with
        everything they require. Adapters build per-skill structures from this, never from the whole registry."""
        return sorted(self._plan.granted)

    def refusal(self, tool: str) -> str | None:
        """The refusal the model gets for calling ``tool`` now, exactly as the guard words it, or ``None`` when the
        tool is callable or unknown to this session (hidden tools are unknown). Adapters that refuse outside the guard
        use it."""
        if tool not in self._tool_index()[1] or tool not in self.registry.tools:
            return None
        if not self.is_bound(tool):
            return self._not_loaded(tool).message
        loaded_now = self._pending.get(tool)
        return None if loaded_now is None else ToolNotLoaded(tool, [], next_step=loaded_now).message

    def is_bound(self, tool: str) -> bool:
        """True if the tool is callable now: built in, ambient, or bound by a loaded skill."""
        return tool in self._view().derived.visible_set

    @property
    def state(self) -> SessionState:
        """Persistable state. JSON safe; resume with ``skills.session(state=...)``."""
        with self._lock:
            out: SessionState = {
                "v": 1,
                "registry": self.registry.digest,
                "loaded": [
                    {
                        "name": e.name,
                        "hash": e.hash,
                        "via": e.via,
                        "tier": "session" if e.tier == "static" else e.tier,
                        "turn": e.turn,
                    }
                    for e in self._entries
                ],
            }
            if self._called:
                out["called"] = list(self._called)
            if self._sent:
                out["sent"] = [{"name": e.name, "hash": e.hash} for e in self._sent]
            return out

    @property
    def stale(self) -> list[str]:
        """Loaded skills whose pinned hash differs from the registry's current content (hot reload, resumed state)."""
        with self._lock:
            return [e.name for e in self._entries if self.registry.get(e.name).hash != e.hash]

    @property
    def missing(self) -> list[str]:
        """Skills in resumed state that the registry no longer has. They were skipped, not loaded."""
        return list(self._missing)

    @property
    def rejected(self) -> list[str]:
        """Skills in restored state that this session refused because they could not have been loaded that way (for
        example a ``via: "model"`` entry for a ``manual`` skill, or a skill outside ``allow``). They are not loaded."""
        return list(self._rejected)

    @property
    def loadable(self) -> list[Skill]:
        """Skills the model may load (the catalog and the enum), sorted by name: not static, not ``loading: manual``,
        inside ``allow`` when set, and with every skill they require loadable too (or static)."""
        return list(self._plan.loadable)

    @property
    def search_mode(self) -> bool:
        """True when the catalog is too large for an enum and the session uses ``search_skills``."""
        return self._plan.search_mode

    @property
    def builtin_schemas(self) -> list[ToolSchema]:
        """Built-in tool definitions this session exposes, in order: load_skill, search_skills, read_skill_resource."""
        return list(self._plan.builtins)

    @property
    def visible_tool_names(self) -> list[str]:
        """Names of tools callable now, in the stable order prompts use: built-ins, ambient tools by name, then tools
        of loaded skills in load order (each skill's in the order it lists them)."""
        return list(self._view().derived.visible)

    @property
    def tools(self) -> list[Tool[Any]]:
        """Every tool a framework should register for this session: the built-ins, then every bindable and ambient
        tool by name, each a recorded core tool with the guard inside (``wrap_tool(tool, session.guard)``). Stable
        for the life of the session. Visibility per step comes from ``prompt().tool_names``."""
        return list(self._tool_index()[0])

    # ------------------------------------------------------------------------------------------------- prompt

    def prompt(
        self,
        input: str | None = None,
        *,
        messages: Sequence[object] | None = None,
        extra: Sequence[ExtraSection | Mapping[str, Any]] | Mapping[str, str] | None = None,
    ) -> Prompt:
        """Build the next request. Deterministic for a given state and arguments. ``input`` is the new user message:
        it feeds triggers and a sync router (each distinct input once) and is never put in the system prompt.
        ``extra`` takes ``turn``-tier sections (a mapping of id to text, or ``ExtraSection`` values). Emits one
        ``context_assembly`` event.

        ::

            p = session.prompt("Where is A-1001?", extra={"date": "2026-11-25"})
        """
        if input is not None and not isinstance(input, str):  # pyright: ignore[reportUnnecessaryIsInstance]
            raise TypeError(
                "prompt(input, messages=...): input is the new user message as a string; pass messages by keyword."
            )
        with self._lock:
            self._pending.clear()
            if input is not None:
                self._apply_input(input, allow_async=False)
            p = build_prompt(self, self._view(), input, messages, extra)
        publish(self.options, p.to_event())
        return p

    def next_step(self) -> None:
        """The model's next step begins: tools bound by ``load_skill`` calls in the previous step become callable.
        ``prompt()`` does this, since every step starts by building one. Call it yourself only if your loop dispatches
        tool calls of several model steps without building a prompt in between. Until then, a tool called in the same
        model step as the ``load_skill`` that bound it is refused: the model has not read the skill's instructions."""
        with self._lock:
            self._pending.clear()

    async def prepare(self, input: str) -> None:
        """Run triggers and the router for an input, awaiting an async router. Call it before ``prompt(input)``."""
        pending = self._apply_input(input, allow_async=True)
        if pending is not None:
            await pending

    # ------------------------------------------------------------------------------------------------ loading

    def load(self, name: str) -> LoadResult:
        """Load a skill from code (``via: manual``) into the session tier of the system prompt. Synchronous and
        atomic. Raises ``SkillNotFound`` for unknown names (a code mistake); budget outcomes and a skill outside
        ``allow`` (``not_allowed``) are returned as values.

        ::

            session.load("refunds").status  # "loaded" | "already_loaded" | "over_budget" | "not_allowed"
        """
        if name not in self.registry:
            raise SkillNotFound(name, did_you_mean(name, self.registry.names))
        # `allow` binds code too: a skill outside the grant (or needing one outside it) is refused like a model load.
        outside = self._outside_grant(name)
        if outside is not None:
            message = (
                f"{name} cannot be loaded in this session."
                if outside == name
                else f"{name} requires {outside}, which cannot be loaded in this session."
            )
            return self._result(True, "manual", LoadResult("not_allowed", name, message=message))
        return self._load(name, "manual", "session", emit_events=True)

    def unload(self, name: str) -> bool:
        """Unload a skill loaded after session start, and any dependency it alone required. Returns ``False`` when
        the skill is not loaded. Raises for unknown names, static (``always``) skills, and skills another loaded
        skill requires."""
        if name not in self.registry:
            raise SkillNotFound(name, did_you_mean(name, self.registry.names))
        with self._lock:
            if name in self._plan.static_set:
                raise ContextError(
                    "context.unload_static", f"{name} is loaded for every session (always) and cannot be unloaded."
                )
            if not self.has(name):
                return False
            by = next((e for e in self._entries if e.name != name and name in self.registry.closure(e.name)), None)
            if by is not None:
                raise ContextError(
                    "context.skill_required_by", f"Cannot unload {name}: {by.name} requires it. Unload {by.name} first."
                )
            kept = [e for e in self._entries if e.name != name]
            deps = self._garbage(kept, None)
            self._commit([e for e in kept if e.name not in deps])
            publish(self.options, skill_unload_event(name, "manual"))
            for d in deps:
                publish(self.options, skill_unload_event(d, "dependency"))
            return True

    async def call(self, tool: str, /, **args: Any) -> ToolResult:  # noqa: ANN401 - tool arguments
        """The one dispatch path, exactly what an adapter does when the model calls a tool: ``load_skill``,
        ``search_skills``, ``read_skill_resource`` or a registry tool, through ``session.tools`` (so the call is
        recorded as a core ``tool_call``, and the guard refuses unbound tools). State changes from ``load_skill``
        happen before the first suspension, so parallel calls from one model turn apply in call order.

        ::

            await session.call("load_skill", name="refunds")
            (await session.call("search_docs", query="x")).refused  # True until the docs skill loads

        Use ``dispatch`` for an arguments mapping and the call options (``call_id``, ``sink``).
        """
        return await self.dispatch(tool, args)

    async def dispatch(
        self,
        tool: str,
        args: Mapping[str, Any] | None = None,
        *,
        call_id: str | None = None,
        sink: SinkLike | None = None,
        attributes: Mapping[str, Any] | None = None,
    ) -> ToolResult:
        """``call`` with arguments as a mapping and the call options: the provider's ``call_id`` (recorded on the
        ``tool_call`` event; ``sync()`` skips calls it has already seen), a ``sink`` to record the call in, and extra
        ``ToolContext.attributes`` for adapters."""
        if call_id is not None:
            with self._lock:
                self._replayed.add(call_id)
        found = self._tool_index()[1].get(tool)
        if found is None:
            hint = did_you_mean(tool, self.visible_tool_names)
            return _fail("context.tool_unknown", f'There is no tool named "{tool}".{suggest(hint)}')
        slot = _Slot()
        if tool == self.options.tool_name:
            # A load changes state here, synchronously, before anything is awaited: parallel calls from one model
            # message then apply in call order whatever core awaits inside its tool wrapper.
            with self._lock:
                self._held = []
                try:
                    slot.applied = self._call_load(dict(args or {}))
                finally:
                    slot.events, self._held = self._held, None
        ctx = ToolContext(
            call_id=call_id,
            sink=sink if sink is not None else self.options.sink,
            attributes={**(attributes or {}), _RESULT_SLOT: slot},
        )
        try:
            value = await found.execute(dict(args or {}), ctx)
        except ToolNotLoaded as err:
            return ToolResult(ok=False, refused=True, content=err.message, error=to_error_info(err))
        except Exception as err:
            error = to_error_info(err)
            return ToolResult(ok=False, content=f"Error: {error.message}", error=error)
        return slot.result or ToolResult(ok=True, value=value, content=_content_of(value))

    def sync(self, messages: Sequence[object]) -> Session:
        """Replay the explicit loads in a conversation that this session has not seen yet, in order: the model's
        answered ``load_skill`` calls, and input triggers over past user messages. Tool calls in the history are never
        replayed: ``tool_called`` triggers fire only from calls this session ran and saw succeed (keep them across
        rebuilds with ``session.state``), so a failed, refused or forged call in a history cannot open one. Idempotent
        by tool-call id. Emits no events: they were emitted when the calls happened. Accepts Anthropic, OpenAI (Chat
        and Responses), AI SDK, LangChain and Pydantic AI message shapes."""
        with self._lock:
            for event in transcript_events(messages):
                if isinstance(event, InputEvent):
                    self._replay_triggers(event.text)
                    continue
                assert isinstance(event, CallEvent)  # noqa: S101 - the union has two members
                call = event.call
                if call.id is not None:
                    if call.id in self._replayed:
                        continue
                    self._replayed.add(call.id)
                # A load the model never saw the result of (an aborted step) did not happen.
                name = call.args.get("name")
                if (
                    call.name == self.options.tool_name
                    and event.answered
                    and isinstance(name, str)
                    and name in self._plan.loadable_set
                ):
                    self._load(name, "model", "transcript", emit_events=False)
        return self

    def _replay_triggers(self, input: str) -> None:
        """Input triggers for a past user message, as they fired when it arrived. No router: its picks are state."""
        for s in self._plan.trigger_skills:
            if not self.has(s.name) and any(m.match(input).passed for m in _matchers_of(s)):
                self._load(s.name, "trigger", "session", emit_events=False)

    # ---------------------------------------------------------------------------------------------- internals

    def _view(self) -> SessionView:
        with self._lock:
            if self._derived is None or self._derived[0] != self._version:
                self._derived = (self._version, self._derive(self._entries))
            return SessionView(self._plan, self._entries, self._derived[1], sum(e.tokens for e in self._sent))

    def _derive(self, entries: Sequence[_Entry]) -> _Derived:
        """Visible tools and token totals for a set of loaded entries (the current ones, or a candidate set)."""
        plan = self._plan
        visible = [b["name"] for b in plan.builtins]
        seen = set(visible)

        def add(t: str) -> None:
            if t not in seen:
                seen.add(t)
                visible.append(t)

        for t in self.registry.ambient:
            add(t)
        for e in plan.statics:
            for t in self.registry.get(e.name).tools:
                add(t)
        for e in entries:
            for t in self.registry.get(e.name).tools:
                add(t)
        counted = (
            [*visible, *(t for t in plan.bindable if t not in seen)] if self.options.expose == "allowed" else visible
        )
        return _Derived(
            visible=visible,
            visible_set=frozenset(seen),
            tools_tokens=sum(plan.tool_tokens(t) for t in counted),
            content_tokens=sum(e.tokens for e in entries),
        )

    def _commit(self, entries: list[_Entry]) -> None:
        # A model-loaded skill's instructions were sent in a load_skill result and cannot be un-sent: when it leaves
        # the loaded set (evicted or unloaded) it stays counted. Eviction frees only its tool schemas.
        keep = {id(e) for e in entries}
        self._sent.extend(e for e in self._entries if e.tier == "transcript" and id(e) not in keep)
        self._entries = entries
        self._names = {*(e.name for e in self._plan.statics), *(e.name for e in entries)}
        self._version += 1

    def _tool_index(self) -> tuple[list[Tool[Any]], dict[str, Tool[Any]]]:
        with self._lock:
            if self._tools is None:
                builtins = [self._builtin_tool(b) for b in self._plan.builtins]
                # Ambient tools and tools a granted skill binds: a tool only skills outside `allow` bind is never
                # registered.
                bindable = {*self._plan.bindable, *self.registry.ambient}
                rest = [
                    wrap_tool(_recorded_once(self.registry.tools[n]), self.guard)
                    for n in sorted(self.registry.tools)
                    if n in bindable or not self.registry.owners_of(n)
                ]
                tools = [*builtins, *rest]
                self._tools = (tools, {t.name: t for t in tools})
            return self._tools

    def _make_guard(self) -> ToolMiddleware:
        def guard(tool: Tool[Any]) -> Tool[Any]:
            if _GUARDED.get(tool) is self or tool.name not in self.registry.tools:
                return tool

            async def execute(args: object, ctx: ToolContext | None) -> object:
                if not self.is_bound(tool.name):
                    raise self._not_loaded(tool.name)
                loaded_now = self._pending.get(tool.name)
                if loaded_now is not None:
                    raise ToolNotLoaded(tool.name, self._granted_owners(tool.name), next_step=loaded_now)
                result = await tool.execute(args, ctx)
                self._record_call(tool.name, result, emit_events=True)
                return result

            guarded = tool.replace(execute=execute)
            _GUARDED[guarded] = self
            return guarded

        return guard

    def _restore(self, state: Mapping[str, Any]) -> None:
        issues = issues_of("context/session-state/v1", state, file="session state")
        if issues:
            raise SpecError(issues, code="context.state_invalid", subject="session state")
        entries: list[_Entry] = []
        have = set(self._plan.static_set)
        for e in cast("list[Mapping[str, Any]]", state["loaded"]):
            name = e["name"]
            if name not in self.registry:
                self._missing.append(name)
                continue
            if name in have:
                continue
            if not self._could_have_loaded(e):
                self._rejected.append(name)
                continue
            tier: Placement = (
                e["tier"]
                if e.get("tier") in ("session", "transcript")
                else ("transcript" if e["via"] == "model" else "session")
            )
            # A dependency added to the registry since the state was saved loads first, so the closure always holds.
            for n in self.registry.closure(name):
                if n in have:
                    continue
                have.add(n)
                s = self.registry.get(n)
                pinned = e["hash"] if n == name else s.hash
                entries.append(self._entry(s, e["via"] if n == name else "requires", tier, e.get("turn") or 0, pinned))
        for c in state.get("called") or ():
            self._called[c] = None
        # Instructions already in the transcript stay counted; their content is recounted with this session's counter.
        # Each skill and content digest counts once: a repeated entry cannot inflate the budget.
        seen: set[tuple[str, str]] = set()
        for sent in state.get("sent") or ():
            key = (sent["name"], sent["hash"])
            if key in seen or sent["name"] not in self.registry:
                continue
            seen.add(key)
            self._sent.append(self._entry(self.registry.get(sent["name"]), "model", "transcript", 0, sent["hash"]))
        self._commit(entries)
        # `called` is a record, never a gate: tool_called triggers are judged on each live call (and its result), so
        # a restored list neither opens a trigger nor keeps one from firing on the next successful call.

    def _could_have_loaded(self, e: Mapping[str, Any]) -> bool:
        """Whether a saved entry is consistent with how this session could have loaded it: model loads only of skills
        the model may load, router loads only of skills a router may pick, trigger loads only of trigger skills.
        ``requires`` entries are re-derived from their dependents, never taken on their own. ``manual`` (code) loads
        are the host's call, so state that a client can write must never reach ``state=`` unchecked. Every entry,
        ``manual`` included, must be inside ``allow`` with everything it requires."""
        if self._outside_grant(e["name"]) is not None:
            return False
        via = e["via"]
        if via == "model":
            return e["name"] in self._plan.loadable_set
        if via == "router":
            return self.options.router is not None and any(s.name == e["name"] for s in self._plan.routable)
        if via == "trigger":
            return any(t.name == e["name"] for t in self._plan.trigger_skills)
        return bool(via == "manual")

    def _not_loaded(self, tool: str) -> ToolNotLoaded:
        """The refusal for a tool that is not bound: name the skills the model may load; with none, say the tool may
        become available (a granted trigger, router or code-only skill binds it) or cannot be used in this session."""
        owners = self._granted_owners(tool)
        later = not owners and any(s in self._plan.granted for s in self.registry.owners_of(tool))
        return ToolNotLoaded(tool, owners, later=later)

    def _granted_owners(self, tool: str) -> list[str]:
        """Skills binding ``tool`` that the model may load: refusals never point the model at a load that would
        fail."""
        return [s for s in self.registry.owners_of(tool) if s in self._plan.loadable_set]

    def _outside_grant(self, name: str) -> str | None:
        """The first skill in ``name``'s closure that is outside ``allow`` and not static, if any."""
        allow = self.options.allow
        if allow is None:
            return None
        return next((n for n in self.registry.closure(name) if n not in self._plan.static_set and n not in allow), None)

    def _entry(self, s: Skill, via: Via, tier: Placement, turn: int, hash: str | None = None) -> _Entry:
        text = skill_block(s) if tier == "transcript" else skill_section(s)
        return _Entry(s.name, hash or s.hash, via, tier, turn, self.options.counter.count(text))

    def _garbage(self, entries: Sequence[_Entry], loading: str | None) -> list[str]:
        """Dependencies loaded via ``requires`` that no remaining entry (or the skill being loaded) needs any more."""
        needed: set[str] = set(self.registry.closure(loading)) if loading is not None else set()
        for e in entries:
            if e.via != "requires":
                needed.update(self.registry.closure(e.name))
        return [e.name for e in entries if e.via == "requires" and e.name not in needed]

    def _usage(self, entries: Sequence[_Entry]) -> _Usage:
        """What ``entries`` cost against each budget constraint."""
        plan = self._plan
        derived = self._derive(entries)
        # Instructions already sent stay counted, including those of transcript entries this candidate set would drop.
        kept = {id(e) for e in entries}
        sent = sum(e.tokens for e in self._sent)
        sent += sum(e.tokens for e in self._entries if e.tier == "transcript" and id(e) not in kept)
        skills = plan.static_skill_tokens + derived.content_tokens + sent
        return _Usage(
            total=plan.instructions_tokens + plan.catalog_floor + skills + derived.tools_tokens,
            skills=skills,
            tools=derived.tools_tokens,
            derived=derived,
        )

    def _over_budget(self, entries: Sequence[_Entry]) -> tuple[Literal["total", "skills", "tools"], str, int] | None:
        """The first budget constraint ``entries`` violate (``input_tokens``, then the skills and tools caps)."""
        budget = self.options.budget
        if budget is None:
            return None
        u = self._usage(entries)
        if budget.input_tokens is not None and u.total > budget.input_tokens:
            return "total", "", budget.input_tokens
        caps = budget.sections or {}
        if caps.get("skills") is not None and u.skills > caps["skills"]:
            return "skills", " in the skills section", caps["skills"]
        if caps.get("tools") is not None and u.tools > caps["tools"]:
            return "tools", " in the tools section", caps["tools"]
        return None

    def _load(self, name: str, via: Via, tier: Placement, *, emit_events: bool) -> LoadResult:
        """Load ``name`` and its missing dependencies (dependency order) at ``tier``. Checks the budget against what
        Context will send next with the catalog at its floor (prompt() degrades the catalog before anything else
        gives way): instructions + static skills + catalog floor + every loaded skill's content + counted tool
        schemas. Over budget, ``evict`` removes the lowest-priority, earliest-loaded model/router/trigger skills
        (never required ones, never a dependency of a remaining skill) until it fits; otherwise nothing changes and
        the result is ``over_budget``."""
        with self._lock:
            reg = self.registry
            target = reg.get(name)
            if self.has(name):
                return self._result(
                    emit_events, via, LoadResult("already_loaded", name, message=f"{name} is already loaded.")
                )
            added = [
                self._entry(reg.get(n), via if n == name else "requires", tier, self._turn)
                for n in reg.closure(name)
                if not self.has(n)
            ]
            kept = list(self._entries)
            evicted: list[str] = []
            over = self._over_budget([*kept, *added])
            if over and self.options.on_over_budget == "evict":
                protect = {*self.options.required, *reg.closure(name)}
                order = [
                    e.name
                    for _, e in sorted(
                        # Only model loads give way (_EVICTABLE): a trigger or router load is policy and is never
                        # evicted.
                        ((i, e) for i, e in enumerate(kept) if e.via in _EVICTABLE and e.name not in protect),
                        key=lambda p: (reg.get(p[1].name).priority, p[0]),
                    )
                ]
                while over:
                    nxt = next(
                        (
                            n
                            for n in order
                            if any(e.name == n for e in kept)
                            and not any(e.name != n and n in reg.closure(e.name) for e in kept)
                        ),
                        None,
                    )
                    if nxt is None:
                        break
                    kept = [e for e in kept if e.name != nxt]
                    deps = self._garbage(kept, name)
                    kept = [e for e in kept if e.name not in deps]
                    evicted.extend([nxt, *deps])
                    over = self._over_budget([*kept, *added])
            if over:
                return self._over_budget_result(emit_events, via, name, added, over)
            before = self._derive(kept)
            after = self._derive([*kept, *added])
            cost = after.content_tokens - before.content_tokens + after.tools_tokens - before.tools_tokens

            # Attribute newly visible tools to the first added skill that binds them, for per-skill events.
            new_tools = [t for t in after.visible if t not in before.visible_set]
            allowed = self.options.expose == "allowed"
            tools_of: dict[str, list[str]] = {}
            claimed: set[str] = set()
            for e in added:
                mine = [t for t in reg.get(e.name).tools if t in new_tools and t not in claimed]
                claimed.update(mine)
                tools_of[e.name] = mine
            self._commit([*kept, *added])
            plan = self._plan
            if emit_events:
                for ev in evicted:
                    self._emit(skill_unload_event(ev, "evicted"))
                for e in added:
                    if e.name == name:
                        continue
                    tools = tools_of.get(e.name, [])
                    tokens = e.tokens + (0 if allowed else sum(plan.tool_tokens(t) for t in tools))
                    self._emit(
                        skill_load_event(
                            skill=e.name, tools=tools, tokens=tokens, via="requires", status="loaded", hash=e.hash
                        )
                    )
            own = tools_of.get(name, [])
            own_entry = next((e for e in added if e.name == name), None)
            own_tokens = (own_entry.tokens if own_entry else 0) + (
                0 if allowed else sum(plan.tool_tokens(t) for t in own)
            )
            return self._result(
                emit_events,
                via,
                LoadResult(
                    "loaded",
                    name,
                    tokens=cost,
                    tools=new_tools,
                    also_loaded=[e.name for e in added if e.name != name],
                    evicted=evicted,
                ),
                (own_tokens, own, target.hash),
            )

    def _over_budget_result(
        self,
        emit_events: bool,
        via: Via,
        name: str,
        added: Sequence[_Entry],
        over: tuple[Literal["total", "skills", "tools"], str, int],
    ) -> LoadResult:
        # Nothing changes. Report what the load needs and what is free against the binding constraint, and the loaded
        # skill whose unload would free the most there.
        key, where, limit = over
        reg = self.registry
        now = self._usage(self._entries)
        nxt = self._usage([*self._entries, *added])
        needs = getattr(nxt, key) - getattr(now, key)
        free = max(0, limit - getattr(now, key))
        # Only code can unload (session.unload), so only a code load gets "unload X first". The model has no unload
        # tool: it is told what it can do, which is to carry on without the skill.
        if via != "manual":
            advice = (
                " Nothing more can be unloaded to make room. Continue without it."
                if self.options.on_over_budget == "evict"
                else " Continue with the skills already loaded."
            )
        else:
            advice = ""
        best = 0
        for e in self._entries if via == "manual" else []:
            if e.name in self.options.required or any(
                x.name != e.name and e.name in reg.closure(x.name) for x in self._entries
            ):
                continue
            freed = getattr(now, key) - getattr(self._usage([x for x in self._entries if x.name != e.name]), key)
            if freed > best:
                best = freed
                advice = f" Unload {e.name} ({fmt(freed)} tokens) first."
        return self._result(
            emit_events,
            via,
            LoadResult(
                "over_budget",
                name,
                tokens=nxt.total - now.total,
                message=f"Loading {name} needs {fmt(needs)} tokens; only {fmt(free)} are free{where}.{advice}",
            ),
        )

    def _result(
        self, emit_events: bool, via: Via, result: LoadResult, event: tuple[int, Sequence[str], str] | None = None
    ) -> LoadResult:
        tokens: int
        tools: Sequence[str]
        if event is not None:
            tokens, tools, hash_ = event
        else:
            tokens, tools, hash_ = result.tokens, (), ""
        if emit_events:
            self._emit(
                skill_load_event(
                    skill=result.skill,
                    tools=tools,
                    tokens=tokens,
                    via=via,
                    status=result.status,
                    hash=hash_,
                    evicted=result.evicted,
                )
            )
        return result

    def _emit(self, event: Any) -> None:  # noqa: ANN401 - a Context event mapping
        """Publish a load event, or hold it while ``dispatch`` applies a load early (see ``_held``)."""
        if self._held is not None:
            self._held.append(event)
        else:
            publish(self.options, event)

    def _call_load(self, args: Mapping[str, Any]) -> ToolResult:
        name = args.get("name")
        if not isinstance(name, str) or not name:
            return _fail("context.args_invalid", f"{self.options.tool_name} needs a skill name.")
        plan = self._plan
        reg = self.registry
        if name not in plan.loadable_set:
            status: LoadStatus = "not_allowed"
            # A skill outside the grant (or needing one outside it) is answered exactly like a name that does not
            # exist, so the model cannot learn which hidden skills a registry holds. Code loads still get not_allowed.
            if name not in reg or name not in plan.granted:
                status = "not_found"
                hint = did_you_mean(name, [s.name for s in plan.loadable])
                message = f'No skill named "{name}".{suggest(hint)}'
            elif name in plan.static_set:
                status = "already_loaded"
                message = f"{name} is already loaded."
            else:
                blocker = next(
                    (
                        n
                        for n in reg.closure(name)
                        if n != name and n not in plan.static_set and not _dependency_may_load(reg.get(n), self.options)
                    ),
                    None,
                )
                message = (
                    f"{name} requires {blocker}, which cannot be loaded in this session."
                    if blocker
                    else f"{name} cannot be loaded in this session."
                )
            r = self._result(True, "model", LoadResult(status, name, message=message))
            return ToolResult(ok=status == "already_loaded", content=message, load=r)
        r = self._load(name, "model", "transcript", emit_events=True)
        loaded = [reg.get(n) for n in [*r.also_loaded, r.skill]] if r.status == "loaded" else []
        # The model has not read these instructions yet: their tools become callable on its next step.
        if r.status == "loaded":
            for t in r.tools:
                self._pending.setdefault(t, r.skill)
        return ToolResult(ok=r.status in ("loaded", "already_loaded"), content=load_result_text(r, loaded), load=r)

    def _call_search(self, args: Mapping[str, Any]) -> ToolResult:
        q = args.get("query")
        hits = rank(q if isinstance(q, str) else "", self._plan.loadable)[:8]
        content = (
            "No skills match. Try different words."
            if not hits
            else "\n".join(f"{h.name}: {self.registry.get(h.name).description}" for h in hits)
        )
        return ToolResult(ok=True, content=content, value=[h.name for h in hits])

    async def _call_resource(self, args: Mapping[str, Any]) -> ToolResult:
        skill = args.get("skill") if isinstance(args.get("skill"), str) else ""
        path = args.get("path") if isinstance(args.get("path"), str) else ""
        if not self.has(cast("str", skill)):
            return _fail("context.skill_not_loaded", f"Load {skill or 'the skill'} before reading its resources.")
        if not is_resource_path(cast("str", path)):
            return _fail(
                "context.resource_path_invalid", f'"{path}" is not a resource path. Use a path exactly as listed.'
            )
        try:
            text = self.registry.read_resource(cast("str", skill), cast("str", path))
            budget = self.options.budget
            cap = (budget.sections or {}).get("resources") if budget else None
            content = truncate_text(text, cap if cap is not None else RESOURCE_CAP, self.options.counter.count)
        except Exception as err:
            info = to_error_info(err)
            return _fail(info.type, info.message)
        return ToolResult(ok=True, value=content, content=content)

    def _record_call(self, name: str, value: object, *, emit_events: bool) -> None:
        """A live call to ``name`` returned ``value`` without raising: fire the tool_called triggers of trigger skills
        not loaded now whose ``result`` matcher (if any) accepts the value. Judged on every call, so a failed attempt
        does not use the trigger up and an evicted policy skill comes back on the next qualifying call."""
        with self._lock:
            self._called[name] = None
            for s in self._plan.trigger_skills:
                if self.has(s.name):
                    continue
                if any(
                    tool == name and (result is None or result.match(value).passed)
                    for tool, result in _result_matchers_of(s)
                ):
                    r = self._load(s.name, "trigger", "session", emit_events=emit_events)
                    # Mid-step, like a model load: calls the model wrote before the gate opened wait for the next step.
                    for t in r.tools if r.status == "loaded" else ():
                        self._pending.setdefault(t, s.name)

    def _apply_input(self, input: str, *, allow_async: bool) -> Awaitable[None] | None:
        """Triggers, then the router, for a new input. Returns an awaitable only for an async router."""
        with self._lock:
            if input in self._inputs:
                return None
            self._inputs.add(input)
            self._turn += 1
            for s in self._plan.trigger_skills:
                if not self.has(s.name) and any(m.match(input).passed for m in _matchers_of(s)):
                    self._load(s.name, "trigger", "session", emit_events=True)
            router = self.options.router
            if router is None:
                return None
            candidates = [s for s in self._plan.routable if not self.has(s.name)]
            allowed = {s.name for s in candidates}

            def apply(names: Sequence[str]) -> None:
                for n in names:
                    if n in allowed and not self.has(n):
                        self._load(n, "router", "session", emit_events=True)

            picked = router.route(input, candidates)
            if not inspect.isawaitable(picked):
                apply(picked)
                return None
            if not allow_async:
                if inspect.iscoroutine(picked):
                    picked.close()
                raise ContextError(
                    "context.router_async",
                    f'Router "{router.name}" is async. Call `await session.prepare(input)` before `session.prompt()`.',
                )

            async def finish() -> None:
                apply(await picked)

            return finish()

    def _builtin_tool(self, b: ToolSchema) -> Tool[Any]:
        name = b["name"]

        async def execute(args: object, ctx: ToolContext | None) -> str:
            # The state change of a load happens synchronously here, before anything is awaited.
            given = cast("dict[str, Any]", args) if isinstance(args, dict) else {}
            slot = ctx.attributes.get(_RESULT_SLOT) if ctx is not None else None
            early = slot if isinstance(slot, _Slot) and slot.applied is not None else None
            if early is not None:
                for event in early.events:
                    publish(self.options, event)
            if name == RESOURCE_TOOL:
                result = await self._call_resource(given)
            elif name == SEARCH_TOOL:
                result = self._call_search(given)
            elif early is not None and early.applied is not None:
                result = early.applied
            else:
                result = self._call_load(given)
            if isinstance(slot, _Slot):
                slot.result = result
            return result.content

        # validate=False: a model's bad arguments (an unknown or hidden skill name) are a result it can read
        # (`not_found`, `not_allowed`), decided by the session, not a schema error. Arguments are still recorded.
        return wrap_tool(
            Tool(
                name=name,
                description=b.get("description"),
                input_schema=b["input_schema"],
                execute=execute,
                validate=False,
            )
        )
