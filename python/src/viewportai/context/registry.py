"""The skill registry: an immutable, validated set of skills, the tools they bind, and session defaults."""

from __future__ import annotations

import asyncio
import os
import weakref
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, fields
from pathlib import Path
from typing import Any, Literal, NotRequired, Unpack, cast

from viewportai.core import SpecError, SpecIssue, Tool, did_you_mean, jcs_digest, tool

from .catalog import catalog_entry
from .config import (
    ResolvedOptions,
    SessionOptions,
    defined,
    env_config,
    load_config,
    to_budget,
)
from .errors import ContextError, SkillNotFound, suggest
from .lint import LintIssue, lint_registry
from .routers.router import resolve_router
from .session import Session, SessionState, session_texts
from .skill import Skill, parse_skill
from .source import RawSkill, SkillSource, from_dir, inline
from .tokens.counter import (
    CounterClients,
    CounterFactory,
    TokenCounter,
    ToolSchema,
    count_tool,
    memoized,
    resolve_counter,
    tool_text,
)
from .tools import RESOURCE_TOOL, SEARCH_TOOL, skill_block, skill_section, tool_schema

__all__ = [
    "LoadOptions",
    "RegistryOptions",
    "SkillRegistry",
    "SkillTokens",
    "aload_skills",
    "load_skills",
]


class RegistryOptions(SessionOptions, total=False):
    """Options for ``load_skills`` and ``SkillRegistry``. Session options set the defaults for every session."""

    tools: Sequence[Tool[Any] | Callable[..., Any]] | Mapping[str, Tool[Any] | Callable[..., Any]]
    """Tools skills may bind. Identity is ``Tool.name``; a mapping's keys must equal the names. Plain typed
    functions are wrapped with ``@tool``."""
    ambient: Sequence[str]
    """Tools visible in every session regardless of loaded skills."""
    unbound: Literal["error", "ambient"]
    """What to do with a tool no skill binds: error (default) or treat it as ambient."""
    strict: bool
    """Lenient loading for third-party folders: problems become warnings where the Agent Skills guide allows."""
    on_conflict: Literal["error", "last_wins"]
    """Two skills with one name across sources: error (default) or the later source wins."""


class LoadOptions(RegistryOptions, total=False):
    """Options only ``load_skills`` takes: where config comes from."""

    config: NotRequired[bool | str | Path]
    """``True`` searches the working directory for ``pyproject.toml``, a path names the file, ``False`` skips it.
    Default: search only when no skills path is passed, since the file can widen where skills come from."""
    cwd: NotRequired[str | Path]
    """Directory to search for the config file and resolve default paths against. Default: the working directory."""
    discover: NotRequired[Literal["none", "agents"]]
    """Scan ``.agents/skills`` and ``.claude/skills`` too (project, then user). Default from config, else ``none``."""
    env: NotRequired[Mapping[str, str]]
    """Environment to read ``VIEWPORT_CONTEXT_*`` from. Default ``os.environ``."""


@dataclass(frozen=True, slots=True)
class SkillTokens:
    """Token counts for one skill, from the registry's counter."""

    catalog: int
    """The full catalog entry."""
    instructions: int
    """The instructions alone (what ``budget`` limits)."""
    tools: int
    """Every tool the skill binds."""


_SOURCE_DEFAULT = "skills"
_TOOL_TOKENS: weakref.WeakKeyDictionary[TokenCounter, weakref.WeakKeyDictionary[Tool[Any], int]] = (
    weakref.WeakKeyDictionary()
)
_Entry = tuple[SkillSource, "RawSkill | Skill | Mapping[str, Any]"]


class _Internals:
    """State shared by a registry and the variants ``configure`` derives from it."""

    def __init__(
        self,
        *,
        skills: Mapping[str, Skill],
        names: list[str],
        tools: Mapping[str, Tool[Any]],
        owners: Mapping[str, list[str]],
        ambient: list[str],
        sources: Mapping[str, SkillSource],
        warnings: list[SpecIssue],
    ) -> None:
        self.skills = skills
        self.names = names
        self.tools = tools
        self.owners = owners
        self.ambient = ambient
        self.sources = sources
        self.warnings = warnings
        self.closures: dict[str, list[str]] = {}
        self.digest: str | None = None


def _run_warm(counter: TokenCounter, texts_of: Callable[[], list[str]]) -> None:
    """Warm a counter that needs it. The texts are built only then: parsing every skill once more just to collect
    them is the biggest cost of a load for the default estimator."""
    warm: Any = getattr(counter, "warm", None)
    if warm is None:
        return
    texts = texts_of()
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        asyncio.run(warm(texts))
        return
    raise ContextError(
        "context.async_required",
        f'The "{counter.name}" counter must be warmed with await; use `await aload_skills(...)` inside async code.',
    )


def _prepare(
    from_: str | Path | SkillSource | Sequence[str | Path | SkillSource] | None, options: LoadOptions
) -> tuple[list[SkillSource], RegistryOptions, TokenCounter]:
    opts = cast("dict[str, Any]", dict(options))
    config: Any = opts.pop("config", None)
    cwd: Any = opts.pop("cwd", None)
    env: Any = opts.pop("env", None)
    discover_arg: Any = opts.pop("discover", None)
    # pyproject.toml can widen where skills come from, so it is read only when you ask: by passing no skills path
    # (convention mode), ``config=True``, or a file.
    read_config = from_ is None if config is None else config is not False
    file_ctx: dict[str, Any] = (
        load_config(cwd=cwd, file=None if config is True else config).context if read_config else {}
    )
    environment = env_config(env)
    file_skills = file_ctx.pop("skills", None)
    file_discover = file_ctx.pop("discover", None)
    env_skills = environment.pop("skills", None)
    discover = discover_arg or file_discover or "none"
    configured = [file_skills] if isinstance(file_skills, str) else file_skills
    if from_ is None:
        listed: Sequence[Any] = env_skills or configured or [_SOURCE_DEFAULT]
    elif isinstance(from_, (str, Path)) or not isinstance(from_, Sequence):
        listed = [from_]
    else:
        listed = from_
    using_default = from_ is None and env_skills is None and configured is None
    sources: list[SkillSource] = [
        from_dir(_resolve_path(cwd, s), optional=using_default and discover == "agents")
        if isinstance(s, (str, Path))
        else s
        for s in listed
    ]
    if discover == "agents":
        sources.extend(_discovered(cwd))
    merged = cast("RegistryOptions", {**defined(file_ctx), **defined(environment), **defined(opts)})
    counter = memoized(
        resolve_counter(merged.get("counter"), factories=merged.get("counters"), clients=merged.get("clients"))
    )
    return sources, merged, counter


def load_skills(
    from_: str | Path | SkillSource | Sequence[str | Path | SkillSource] | None = None,
    /,
    **options: Unpack[LoadOptions],
) -> SkillRegistry:
    """Load skills from folders or sources, apply config (arguments > environment > ``pyproject.toml`` > defaults),
    validate them against the tools they bind, and warm the counter.

    ::

        skills = load_skills("skills/", tools=[lookup_order, issue_refund], budget=8_000)
        skills = load_skills()  # skills/ and settings from [tool.viewport.context] and VIEWPORT_CONTEXT_*

    Remote counters need ``await aload_skills(...)``.
    """
    sources, merged, counter = _prepare(from_, options)
    entries: list[_Entry] = [(source, entry) for source in sources for entry in source.read()]
    _run_warm(counter, lambda: _texts_of(entries, merged))
    registry = _build(entries, {**merged, "counter": counter})
    _run_warm(counter, lambda: [*_tool_texts(registry), *session_texts(registry)])
    return registry


async def aload_skills(
    from_: str | Path | SkillSource | Sequence[str | Path | SkillSource] | None = None,
    /,
    **options: Unpack[LoadOptions],
) -> SkillRegistry:
    """``load_skills`` for async code: awaits sources with ``aread()`` and counters with ``warm()`` (remote counters
    such as ``counters.anthropic(client, model)``)."""
    sources, merged, counter = _prepare(from_, options)
    entries: list[_Entry] = []
    for source in sources:
        aread: Any = getattr(source, "aread", None)
        items: Sequence[Any] = await aread() if aread is not None else source.read()
        entries.extend((source, entry) for entry in items)
    warm: Any = getattr(counter, "warm", None)
    if warm is not None:
        await warm(_texts_of(entries, merged))
    registry = _build(entries, {**merged, "counter": counter})
    if warm is not None:
        await warm([*_tool_texts(registry), *session_texts(registry)])
    return registry


def _resolve_path(cwd: str | Path | None, p: str | Path) -> str:
    s = str(p)
    if cwd is None or os.path.isabs(s):
        return s
    return os.path.join(str(cwd), s)


def _discovered(cwd: str | Path | None) -> list[SkillSource]:
    """The cross-client skill folders (agentskills.io client guide): project first, then user."""
    base = Path(cwd) if cwd is not None else Path.cwd()
    home = Path.home()
    dirs = [
        base / ".agents" / "skills",
        base / ".claude" / "skills",
        home / ".agents" / "skills",
        home / ".claude" / "skills",
    ]
    return [from_dir(d, optional=True, shadowable=True) for d in dirs]


def _skill_texts(s: Skill) -> list[str]:
    return [
        s.instructions,
        skill_block(s),
        skill_section(s),
        catalog_entry(s),
        catalog_entry(s, "sentence"),
        catalog_entry(s, "name"),
    ]


def _texts_of(entries: Sequence[_Entry], options: RegistryOptions) -> list[str]:
    """Every text a remote counter should count before the registry is built."""
    out: list[str] = []
    instructions = options.get("instructions")
    if instructions:
        out.append(instructions)
    for _, entry in entries:
        if isinstance(entry, RawSkill):
            r = parse_skill(
                entry.text,
                file=entry.file,
                resources=entry.resources,
                strict=False,
            )
            if r.skill is not None:
                out.extend(_skill_texts(r.skill))
        elif isinstance(entry, Skill):
            out.extend(_skill_texts(entry))
    return out


def _tool_schema_of(t: Tool[Any]) -> ToolSchema:
    return tool_schema(t)


def _tool_texts(registry: SkillRegistry) -> list[str]:
    return [tool_text(_tool_schema_of(t)) for t in registry.tools.values()]


class SkillRegistry:
    """An immutable, validated set of skills, the tools they bind, and session defaults. Build it once at startup and
    share it across threads and requests; ``session()`` gives each conversation its own state.

    ::

        skills = SkillRegistry([Skill(name="voice", description="Tone.")], budget=4_000)
        session = skills.session()
    """

    options: ResolvedOptions
    """Resolved session defaults."""
    _internals: _Internals

    def __init__(self, skills: Sequence[Skill | Mapping[str, Any]], **options: Unpack[RegistryOptions]) -> None:
        """Build a registry from skills defined in code. Validates synchronously; reads no config file."""
        source = inline(skills)
        built = _build([(source, s) for s in skills], options)
        self._internals = built._internals
        self.options = built.options

    @classmethod
    def from_internals(cls, internals: _Internals, options: ResolvedOptions) -> SkillRegistry:
        r = object.__new__(cls)
        r._internals = internals
        r.options = options
        return r

    @property
    def names(self) -> list[str]:
        """Skill names, sorted."""
        return list(self._internals.names)

    @property
    def size(self) -> int:
        """Number of skills."""
        return len(self._internals.names)

    def __len__(self) -> int:
        return len(self._internals.names)

    def __iter__(self) -> Iterator[Skill]:
        """Skills in name order."""
        skills = self._internals.skills
        return iter([skills[n] for n in self._internals.names])

    def __contains__(self, name: object) -> bool:
        return name in self._internals.skills

    def has(self, name: str) -> bool:
        """True if a skill has this name."""
        return name in self._internals.skills

    def get(self, name: str) -> Skill:
        """The skill with this name. Raises ``SkillNotFound`` (with a did-you-mean) for unknown names."""
        s = self._internals.skills.get(name)
        if s is None:
            raise SkillNotFound(name, did_you_mean(name, self._internals.names))
        return s

    @property
    def tools(self) -> Mapping[str, Tool[Any]]:
        """Every tool the registry knows, by name."""
        return self._internals.tools

    @property
    def ambient(self) -> list[str]:
        """Tools visible in every session, sorted."""
        return list(self._internals.ambient)

    def owners_of(self, tool_name: str) -> list[str]:
        """Skills that bind a tool, sorted. Empty for ambient tools."""
        return list(self._internals.owners.get(tool_name, ()))

    @property
    def warnings(self) -> list[SpecIssue]:
        """Warnings collected while loading (lenient mode, shadowed skills)."""
        return list(self._internals.warnings)

    def tokens(self, name: str, counter: TokenCounter | None = None) -> SkillTokens:
        """Token counts for a skill with the given counter (default: the registry's)."""
        c = counter or self.options.counter
        s = self.get(name)
        return SkillTokens(
            catalog=c.count(catalog_entry(s)),
            instructions=c.count(s.instructions),
            tools=sum(self.tool_tokens(t, c) for t in s.tools),
        )

    def tool_tokens(self, name: str, counter: TokenCounter | None = None) -> int:
        """Tokens of one tool definition with the given counter. Memoized per (counter, tool object), process-wide:
        every registry sharing a tool object (the tenants of one pack) shares the counts. Keyed on immutable objects,
        never on per-tenant state; a counter that cannot be weakly referenced is not memoized."""
        c = counter or self.options.counter
        t = self._internals.tools.get(name)
        if t is None:
            raise ContextError("context.tool_unknown", f'Unknown tool "{name}".')
        memo: weakref.WeakKeyDictionary[Tool[Any], int] | None
        hit: int | None
        try:
            memo = _TOOL_TOKENS.get(c)
            if memo is None:
                memo = weakref.WeakKeyDictionary()
                _TOOL_TOKENS[c] = memo
            hit = memo.get(t)
        except TypeError:  # the counter is not weak-referenceable or hashable
            return count_tool(c, tool_schema(t))
        if hit is not None:
            return hit
        n = count_tool(c, tool_schema(t))
        memo[t] = n
        return n

    def closure(self, name: str) -> list[str]:
        """Skills to load before ``name``, then ``name``, in dependency order (depth first, ``requires`` order)."""
        i = self._internals
        hit = i.closures.get(name)
        if hit is None:
            out: list[str] = []
            seen: set[str] = set()

            def visit(n: str) -> None:
                if n in seen:
                    return
                seen.add(n)
                for dep in self.get(n).requires:
                    visit(dep)
                out.append(n)

            visit(name)
            hit = out
            i.closures[name] = hit
        return hit

    def configure(self, **options: Unpack[SessionOptions]) -> SkillRegistry:
        """A new registry with the same skills and tools and different session defaults. Validates the names it is
        given.

        ::

            small = skills.configure(budget=4_000, expose="deferred")
        """
        current = {f.name: getattr(self.options, f.name) for f in fields(self.options)}
        return SkillRegistry.from_internals(
            self._internals, _resolve({**current, **defined(options)}, self._internals, ceiling=self.options.allow)
        )

    def extend(
        self,
        *,
        skills: Sequence[Skill | Mapping[str, Any]] = (),
        tools: Sequence[Tool[Any] | Callable[..., Any]] = (),
        on_conflict: Literal["error", "last_wins"] | None = None,
        ambient: Sequence[str] = (),
        **options: Unpack[SessionOptions],
    ) -> SkillRegistry:
        """A new registry with this one's skills plus more: a tenant's own skills on top of a shared pack. Base skills
        are the same immutable values (parsed once, never re-read), tools and session defaults carry over, and
        ``options`` override defaults for the new registry. A skill with a base skill's name is an error unless
        ``on_conflict="last_wins"`` (the tenant's version replaces the pack's). Only what is new is validated, so a
        tenant skill can require pack skills and bind pack tools (under a pack ``allow``, only tools a granted pack
        skill binds). For the same skills with different defaults (a tenant's ``allow`` list or budget),
        ``configure()`` is cheaper: it shares everything.

        ::

            pack = load_skills("packs/support-v3", tools=tools)
            acme = pack.extend(skills=acme_skills, tools=[acme_crm], allow=["refunds", "acme-voice"])
        """
        internals = _extend_internals(self._internals, skills, tools, on_conflict, ambient)
        current = {f.name: getattr(self.options, f.name) for f in fields(self.options)}
        try:
            # A tenant can grant its own new skills, but never widen the pack's grant over pack skills.
            base = self.options.allow
            ceiling = (
                None if base is None else (*base, *(s.name if isinstance(s, Skill) else s["name"] for s in skills))
            )
            resolved = _resolve({**current, **defined(options)}, internals, ceiling=ceiling)
        except SpecError as err:
            raise SpecError(err.issues, code="context.skills_invalid", subject="skills") from err
        over: list[SpecIssue] = []
        # Under a pack grant, a tenant skill binds only its own tools, ambient tools and tools a granted pack skill
        # binds: naming a tool only hidden pack skills bind would reach past the grant.
        base_allow = self.options.allow
        if base_allow is not None:
            # A tool already in the pack counts only through the pack (passing the same Tool object again adds nothing).
            reachable = {name for name in (_as_tool(t).name for t in tools) if name not in self.tools}
            reachable.update(n for n in self.tools if not self.owners_of(n))
            # Tools of granted pack skills the model can load (or that are always loaded): never a tool a trigger,
            # router or code-only skill gates.
            for s in self:
                if s.loading in ("model", "always") and all(n in base_allow for n in self.closure(s.name)):
                    reachable.update(s.tools)
            over.extend(
                SpecIssue(
                    path="ambient",
                    code="context.not_allowed",
                    message=f'ambient names "{t}", which only skills outside the pack\'s allow bind.',
                )
                for t in ambient
                if t not in reachable
            )
            for entry in skills:
                name = entry.name if isinstance(entry, Skill) else entry["name"]
                for t in internals.skills[name].tools:
                    if t not in reachable:
                        over.append(
                            SpecIssue(
                                path="tools",
                                code="context.not_allowed",
                                message=f'Skill "{name}" binds "{t}", which only skills outside the pack\'s allow '
                                "bind.",
                            )
                        )
        for entry in skills:
            skill = internals.skills[entry.name if isinstance(entry, Skill) else entry["name"]]
            if skill.budget is None:
                continue
            used = resolved.counter.count(skill.instructions)
            if used > skill.budget:
                over.append(
                    SpecIssue(
                        path="budget",
                        code="context.skill_over_budget",
                        message=(
                            f'Skill "{skill.name}" instructions are {used} tokens ({resolved.counter.name}), '
                            f"over its budget of {skill.budget}."
                        ),
                    )
                )
        if over:
            raise SpecError(over, code="context.skills_invalid", subject="skills")
        return SkillRegistry.from_internals(internals, resolved)

    def session(
        self,
        *,
        state: Mapping[str, Any] | SessionState | None = None,
        messages: Sequence[object] | None = None,
        **options: Unpack[SessionOptions],
    ) -> Session:
        """Start a session (one conversation). Options override this registry's defaults for that session only;
        ``state`` resumes from persisted state and ``messages`` rebuilds from a conversation.

        ::

            session = skills.session(messages=history)
        """
        return Session(self, state=state, messages=messages, **options)

    def read_resource(self, skill: str, path: str) -> str:
        """Read a resource file of a skill, confined to the skill's directory. Raises ``context.resource_unknown`` for
        a path the skill does not list."""
        s = self.get(skill)
        if path not in s.resources:
            raise ContextError(
                "context.resource_unknown",
                f'Skill "{skill}" has no resource "{path}".',
                details={"resources": list(s.resources)},
            )
        source = self._internals.sources.get(skill)
        reader: Any = getattr(source, "read_resource", None)
        if reader is None:
            raise ContextError("context.resource_unavailable", f'The source of skill "{skill}" cannot read resources.')
        return cast("str", reader(s, path))

    @property
    def digest(self) -> str:
        """``jcs_digest({skills: [hash, ...] (name order), tools: [schema, ...] (name order)})``. Persisted session
        state records it."""
        i = self._internals
        if i.digest is None:
            i.digest = jcs_digest(
                {
                    "skills": [i.skills[n].hash for n in i.names],
                    "tools": [_plain_schema(tool_schema(i.tools[n])) for n in sorted(i.tools)],
                }
            )
        return i.digest

    def lint(self, *, portable: bool = False) -> list[LintIssue]:
        """Problems as data: load warnings, plus checks that do not stop a load (long or nondeterministic
        instructions, skills the model can never load) and, with ``portable``, frontmatter a strict Agent Skills
        consumer rejects.

        ::

            for issue in skills.lint(portable=True):
                print(issue.severity, issue.message)
        """
        return lint_registry(self, portable=portable)


def _plain_schema(schema: ToolSchema) -> dict[str, Any]:
    return dict(schema)


def _resolve(o: Mapping[str, Any], i: _Internals, ceiling: Sequence[str] | None = None) -> ResolvedOptions:
    """Resolve and validate session options. ``ceiling`` is the grant of the registry these options derive from
    (``configure``, ``extend``, a session's overrides): ``allow`` can narrow it, never widen it, so the result is the
    intersection."""
    """Resolve and validate session options against a set of skills. Raises SpecError for unknown names."""
    issues: list[SpecIssue] = []
    # A registry tool named like a built-in would shadow it, and count as always bound (no guard).
    for reserved in (o.get("tool_name") or "load_skill", SEARCH_TOOL, RESOURCE_TOOL):
        if reserved in i.tools:
            issues.append(
                _tool_issue(
                    reserved, f'Tool name "{reserved}" is reserved for Context\'s built-in tool. Rename your tool.'
                )
            )
    if o.get("tool_name") in (SEARCH_TOOL, RESOURCE_TOOL):
        issues.append(
            SpecIssue(
                path="tool_name",
                code="context.options_invalid",
                message=f'tool_name "{o.get("tool_name")}" is the name of another built-in tool. '
                "Choose a different name.",
            )
        )
    for key in ("always", "required", "allow"):
        given: Sequence[str] = o.get(key) or ()
        for n in given:
            if n not in i.skills:
                hint = did_you_mean(n, i.names)
                issues.append(
                    SpecIssue(
                        path=key,
                        code="context.skill_missing",
                        message=f'{key} names "{n}", which does not exist.{suggest(hint)}',
                        suggestion=hint,
                    )
                )
    # `allow` is the grant every load path honors, so an explicit `always` outside it (or needing a skill outside it)
    # is a contradiction, not a silent drop. A skill marked `loading: always` outside the grant is simply not loaded.
    given_allow: Sequence[str] | None = o.get("allow")
    granted: Sequence[str] | None = (
        given_allow if ceiling is None else ceiling if given_allow is None else [n for n in given_allow if n in ceiling]
    )
    if granted is not None and not issues:
        for n in o.get("always") or ():
            outside = next((d for d in _closure_of(n, i.skills) if d not in granted), None)
            if outside is not None:
                issues.append(
                    SpecIssue(
                        path="always",
                        code="context.not_allowed",
                        message=f'always names "{n}", which is outside allow.'
                        if outside == n
                        else f'always names "{n}", which requires "{outside}", outside allow.',
                    )
                )
    if issues:
        raise SpecError(issues, code="context.options_invalid", subject="session options")
    # Only the explicit list: skills marked `loading: always` are read from the current skills when a plan is built,
    # so `extend` can replace one with a skill that is not `always`.
    always: list[str] = list(o.get("always") or ())
    counters: Mapping[str, CounterFactory] = o.get("counters") or {}
    clients = cast("CounterClients", o.get("clients") or {})
    catalog_limit = o.get("catalog_limit")
    if catalog_limit is None:
        catalog_limit = 64
    if isinstance(catalog_limit, bool) or not isinstance(catalog_limit, int) or catalog_limit < 0:
        raise ContextError("context.options_invalid", "catalog_limit must be a non-negative integer.")
    allow = granted
    return ResolvedOptions(
        budget=to_budget(o.get("budget")),
        counter=memoized(resolve_counter(o.get("counter"), factories=counters, clients=clients)),
        expose=o.get("expose") or "auto",
        catalog=o.get("catalog") or "system",
        catalog_limit=catalog_limit,
        on_over_budget=o.get("on_over_budget") or "evict",
        router=resolve_router(o.get("router"), o.get("routers") or {}),
        always=tuple(always),
        required=tuple(o.get("required") or ()),
        allow=tuple(allow) if allow is not None else None,
        resources=bool(o.get("resources")),
        tool_name=o.get("tool_name") or "load_skill",
        instructions=o.get("instructions") or "",
        clients=clients,
        counters=counters,
        routers=o.get("routers") or {},
        sink=o.get("sink"),
        on_event=o.get("on_event"),
    )


def _closure_of(name: str, skills: Mapping[str, Skill]) -> list[str]:
    """``name`` and every skill it requires, transitively (order not significant)."""
    seen: dict[str, None] = {}

    def visit(n: str) -> None:
        if n in seen:
            return
        seen[n] = None
        s = skills.get(n)
        for dep in s.requires if s is not None else ():
            visit(dep)

    visit(name)
    return list(seen)


def _tool_issue(name: str, message: str) -> SpecIssue:
    return SpecIssue(path=f"tools.{name}", code="context.tool_invalid", message=message)


def _as_tool(t: Tool[Any] | Callable[..., Any]) -> Tool[Any]:
    found: Any = t if isinstance(t, Tool) else tool(t)  # pyright: ignore[reportUnknownVariableType]  # core's tool() overloads are generic over the function's signature
    return found  # type: ignore[no-any-return]


class _Layered(Mapping[str, Any]):
    """A read-only mapping over a shared base mapping plus a few own entries (which win). Tenant registries built with
    ``extend`` hold only their own skills, tools and owner lists; everything else is the pack's, shared by
    reference. Iteration is the base's order, then own-only keys."""

    def __init__(self, base: Mapping[str, Any], own: Mapping[str, Any]) -> None:
        self._base = base
        self._own = own
        self._size = len(base) + sum(1 for k in own if k not in base)

    def __getitem__(self, key: str) -> Any:  # noqa: ANN401
        if key in self._own:
            return self._own[key]
        return self._base[key]

    def __contains__(self, key: object) -> bool:
        return key in self._own or key in self._base

    def __len__(self) -> int:
        return self._size

    def __iter__(self) -> Iterator[str]:
        yield from self._base
        for k in self._own:
            if k not in self._base:
                yield k


def _extend_internals(
    base: _Internals,
    skills_in: Iterable[Skill | Mapping[str, Any]],
    tools_in: Iterable[Tool[Any] | Callable[..., Any]],
    on_conflict: str | None,
    extra_ambient: Sequence[str],
) -> _Internals:
    """Internals for ``extend``: validate only what is new, share the rest of the base by reference."""
    issues: list[SpecIssue] = []
    source = inline(list(skills_in))
    own_skills: dict[str, Skill] = {}
    for entry in source.read():
        try:
            skill = entry if isinstance(entry, Skill) else Skill(**cast("Mapping[str, Any]", entry))
        except SpecError as err:
            issues.extend(err.issues)
            continue
        if skill.name in own_skills or (skill.name in base.skills and on_conflict != "last_wins"):
            issues.append(
                SpecIssue(
                    path="name",
                    code="context.skill_duplicate",
                    message=(
                        f'Skill "{skill.name}" is defined twice (the base registry and extend). '
                        'Rename one, or pass on_conflict="last_wins".'
                    ),
                )
            )
            continue
        own_skills[skill.name] = skill
    own_tools: dict[str, Tool[Any]] = {}
    for raw in tools_in:
        t = _as_tool(raw)
        if t.name in own_tools or (t.name in base.tools and base.tools[t.name] is not t):
            issues.append(_tool_issue(t.name, f'Tool "{t.name}" is passed twice.'))
            continue
        if t.name not in base.tools:
            own_tools[t.name] = t
    skills: Mapping[str, Skill] = _Layered(base.skills, own_skills) if own_skills else base.skills
    tools: Mapping[str, Tool[Any]] = _Layered(base.tools, own_tools) if own_tools else base.tools
    added = [n for n in own_skills if n not in base.skills]
    names = sorted([*base.names, *added]) if added else base.names

    # Owner lists change only for tools of new or replaced skills.
    affected: dict[str, None] = {}
    for s in own_skills.values():
        for name_ in s.tools:
            affected[name_] = None
    for n in own_skills:
        replaced = base.skills.get(n)
        for name_ in replaced.tools if replaced is not None else ():
            affected[name_] = None
    own_owners = {tn: [n for n in names if tn in skills[n].tools] for tn in affected}
    owners: Mapping[str, list[str]] = _Layered(base.owners, own_owners) if own_owners else base.owners

    for s in own_skills.values():
        for idx, bound in enumerate(s.tools):
            if bound not in tools:
                hint = did_you_mean(bound, tools)
                issues.append(
                    SpecIssue(
                        path=f"tools[{idx}]",
                        code="context.tool_missing",
                        message=(
                            f'Skill "{s.name}" binds tool "{bound}", which was not passed to extend or the base '
                            f"registry.{suggest(hint)}"
                        ),
                        suggestion=hint,
                    )
                )
        for idx, dep in enumerate(s.requires):
            if dep not in skills:
                hint = did_you_mean(dep, names)
                issues.append(
                    SpecIssue(
                        path=f"requires[{idx}]",
                        code="context.skill_missing",
                        message=f'Skill "{s.name}" requires "{dep}", which does not exist.{suggest(hint)}',
                        suggestion=hint,
                    )
                )
    if own_skills:
        cycle = _find_cycle(skills)
        if cycle:
            issues.append(
                SpecIssue(
                    path="requires",
                    code="context.requires_cycle",
                    message=f"requires has a cycle: {' -> '.join(cycle)}.",
                )
            )
    for a in extra_ambient:
        if a not in tools:
            issues.append(_tool_issue(a, f'Ambient tool "{a}" is not a tool of this registry.'))
    ambient = sorted({*base.ambient, *extra_ambient}) if extra_ambient else base.ambient
    for tn in [*own_tools, *affected]:
        if owners.get(tn) or tn in ambient:
            continue
        issues.append(
            _tool_issue(
                tn, f'Tool "{tn}" is not bound by any skill. Add it to a skill\'s tools, or list it in ambient.'
            )
        )
    if issues:
        raise SpecError(issues, code="context.skills_invalid", subject="skills")
    own_sources: dict[str, SkillSource] = dict.fromkeys(own_skills, source)
    return _Internals(
        skills=skills,
        names=names,
        tools=tools,
        owners=owners,
        ambient=ambient,
        sources=_Layered(base.sources, own_sources) if own_sources else base.sources,
        warnings=base.warnings,
    )


def _find_cycle(skills: Mapping[str, Skill]) -> list[str] | None:
    state: dict[str, int] = {}
    stack: list[str] = []

    def visit(n: str) -> list[str] | None:
        if state.get(n) == 2:
            return None
        if state.get(n) == 1:
            return [*stack[stack.index(n) :], n]
        state[n] = 1
        stack.append(n)
        for d in skills[n].requires:
            if d not in skills:
                continue
            c = visit(d)
            if c:
                return c
        stack.pop()
        state[n] = 2
        return None

    for n in sorted(skills):
        c = visit(n)
        if c:
            return c
    return None


def _build(entries: Sequence[_Entry], options: RegistryOptions) -> SkillRegistry:
    """Validate everything and build the registry. Collects every problem into one SpecError."""
    issues: list[SpecIssue] = []
    warnings: list[SpecIssue] = []
    skills: dict[str, Skill] = {}
    sources: dict[str, SkillSource] = {}
    strict = options.get("strict", True)

    for source, entry in entries:
        skill: Skill | None = None
        if isinstance(entry, RawSkill):
            r = parse_skill(
                entry.text,
                file=entry.file,
                dir_name=entry.dir_name,
                resources=entry.resources,
                strict=strict,
                sidecar_text=entry.sidecar_text,
                sidecar_file=entry.sidecar_file,
            )
            issues.extend(r.issues)
            warnings.extend(r.warnings)
            skill = r.skill
        elif isinstance(entry, Skill):
            skill = entry
        else:
            try:
                skill = Skill(**entry)
            except SpecError as err:
                issues.extend(err.issues)
        if skill is None:
            continue
        existing = skills.get(skill.name)
        if existing is not None:
            where = (
                f"{existing.location or getattr(sources.get(skill.name), 'label', 'inline')} and "
                f"{skill.location or source.label}"
            )
            if getattr(source, "shadowable", False):
                warnings.append(
                    SpecIssue(
                        path="name",
                        code="context.skill_shadowed",
                        message=f'Skill "{skill.name}" is defined twice ({where}); the first one is used.',
                        file=skill.location,
                    )
                )
                continue
            if options.get("on_conflict") != "last_wins":
                issues.append(
                    SpecIssue(
                        path="name",
                        code="context.skill_duplicate",
                        message=(
                            f'Skill "{skill.name}" is defined twice ({where}). '
                            'Rename one, or pass on_conflict="last_wins".'
                        ),
                        file=skill.location,
                    )
                )
                continue
        skills[skill.name] = skill
        sources[skill.name] = source

    # Tools
    tools: dict[str, Tool[Any]] = {}
    given = options.get("tools") or []
    pairs: list[tuple[str | None, Tool[Any]]] = (
        [(k, _as_tool(v)) for k, v in given.items()]
        if isinstance(given, Mapping)
        else [(None, _as_tool(t)) for t in given]
    )
    for key, t in pairs:
        if key is not None and key != t.name:
            issues.append(
                _tool_issue(
                    key, f'Tool mapping key "{key}" does not match the tool\'s name "{t.name}". Keys are wire names.'
                )
            )
        if t.name in tools:
            issues.append(_tool_issue(t.name, f'Tool "{t.name}" is passed twice.'))
        tools[t.name] = t

    names = sorted(skills)
    owners: dict[str, list[str]] = {}
    for n in names:
        s = skills[n]
        for idx, bound in enumerate(s.tools):
            if bound not in tools:
                hint = did_you_mean(bound, tools)
                issues.append(
                    SpecIssue(
                        path=f"tools[{idx}]",
                        code="context.tool_missing",
                        message=(
                            f'Skill "{n}" binds tool "{bound}", which was not passed to load_skills.{suggest(hint)}'
                        ),
                        suggestion=hint,
                        file=s.location,
                    )
                )
            owners.setdefault(bound, []).append(n)
        for idx, dep in enumerate(s.requires):
            if dep not in skills:
                hint = did_you_mean(dep, names)
                issues.append(
                    SpecIssue(
                        path=f"requires[{idx}]",
                        code="context.skill_missing",
                        message=(f'Skill "{n}" requires "{dep}", which does not exist.{suggest(hint)}'),
                        suggestion=hint,
                        file=s.location,
                    )
                )
    cycle = _find_cycle(skills)
    if cycle:
        issues.append(
            SpecIssue(
                path="requires", code="context.requires_cycle", message=f"requires has a cycle: {' -> '.join(cycle)}."
            )
        )

    ambient = list(options.get("ambient") or ())
    for a in ambient:
        if a not in tools:
            issues.append(_tool_issue(a, f'Ambient tool "{a}" was not passed to load_skills.'))
    for tname in sorted(tools):
        if tname in owners or tname in ambient:
            continue
        if options.get("unbound") == "ambient":
            ambient.append(tname)
        else:
            issues.append(
                _tool_issue(
                    tname,
                    f'Tool "{tname}" is not bound by any skill. Add it to a skill\'s tools, list it in ambient, '
                    'or pass unbound="ambient".',
                )
            )
    ambient.sort()

    internals = _Internals(
        skills=skills,
        names=names,
        tools=tools,
        owners=owners,
        ambient=ambient,
        sources=sources,
        warnings=warnings,
    )
    resolved: ResolvedOptions | None = None
    if not issues:
        try:
            resolved = _resolve(options, internals)
        except SpecError as err:
            issues.extend(err.issues)

    # Per-skill instruction budgets, counted with the registry's counter.
    if resolved is not None:
        for n in names:
            s = skills[n]
            if s.budget is None:
                continue
            used = resolved.counter.count(s.instructions)
            if used > s.budget:
                issues.append(
                    SpecIssue(
                        path="budget",
                        code="context.skill_over_budget",
                        message=(
                            f'Skill "{n}" instructions are {used} tokens ({resolved.counter.name}), '
                            f"over its budget of {s.budget}."
                        ),
                        file=s.location,
                    )
                )
    if issues or resolved is None:
        raise SpecError(issues, code="context.skills_invalid", subject="skills")
    return SkillRegistry.from_internals(internals, resolved)
