"""Prompt assembly: sections in cache-friendly order, fitted to the budget, as an immutable value."""

from __future__ import annotations

import json
from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import TYPE_CHECKING, Any, Final, Literal, cast

from viewportai.core import Tool, jcs_digest, stable_json

from .catalog import CatalogLevel, catalog_usage, render_catalog
from .errors import ContextBudgetExceeded, ContextError, fmt
from .render.anthropic import render_anthropic
from .render.gemini import render_gemini
from .render.generic import render_generic
from .render.openai import render_openai
from .text import normalize_text, truncate_text
from .tools import skill_section, tool_schema

if TYPE_CHECKING:
    from .config import ContextBudget, Expose
    from .session import Session, SessionView
    from .tokens.counter import ToolSchema

__all__ = [
    "BudgetReport",
    "Dropped",
    "ExtraSection",
    "Prompt",
    "PromptPrefix",
    "Provider",
    "Renderer",
    "Section",
    "SectionBudget",
    "Tier",
    "build_prompt",
    "register_renderer",
]

Tier = Literal["static", "session", "turn", "transcript", "request"]
"""Where a section lives. ``static``, ``session`` and ``turn`` are rendered in the system prompt in that order;
``transcript`` (model-loaded skills) and ``request`` (messages, input, tools) are counted, not rendered there."""

Provider = Literal["anthropic", "openai", "gemini", "generic"]
"""Built-in provider names for ``prompt.render()``."""

Renderer = Callable[..., Any]
"""Turns a prompt into a provider request shape: ``renderer(prompt, **options)``."""

_RENDERERS: dict[str, Renderer] = {
    "anthropic": render_anthropic,
    "openai": render_openai,
    "gemini": render_gemini,
    "generic": render_generic,
}


def register_renderer(name: str, renderer: Renderer) -> None:
    """Register a renderer for ``prompt.render(name)``::

    register_renderer("mine", lambda p: {"system": p.system, "tools": p.tool_names})
    """
    _RENDERERS[name] = renderer


@dataclass(frozen=True, slots=True)
class ExtraSection:
    """A caller-supplied section for the ``turn`` tier: retrieved snippets, the date, ids."""

    id: str
    text: str
    truncate: bool = True
    """Over budget, a section may be cut at a paragraph boundary and then dropped entirely. ``False`` keeps it whole:
    never truncated, never dropped."""
    priority: int = 50
    """0-100. Lower gives way first; ties go in the order given."""


@dataclass(frozen=True, slots=True)
class Section:
    """One block of a prompt."""

    id: str
    tier: Tier
    tokens: int
    required: bool
    """Never truncated or dropped (everything except turn extras that allow truncation)."""
    text: str | None = None
    """The rendered text, for sections in the system prompt."""
    priority: int | None = None
    """Present for skill sections and extras."""

    def to_dict(self) -> dict[str, Any]:
        """The wire shape, without the text."""
        out: dict[str, Any] = {"id": self.id, "tier": self.tier, "tokens": self.tokens, "required": self.required}
        if self.priority is not None:
            out["priority"] = self.priority
        return out


@dataclass(frozen=True, slots=True)
class SectionBudget:
    """One section cap against what the section used."""

    used: int
    limit: int
    ok: bool


@dataclass(frozen=True, slots=True)
class BudgetReport:
    """Tokens against the budget. Prints as ``1,184 / 8,000 tokens (ok)``."""

    used: int
    ok: bool
    """Within ``input_tokens`` and every section cap."""
    scope: Literal["context", "request"]
    """``context``: Context's own share; ``request``: messages were passed and counted too."""
    input_tokens: int | None = None
    remaining: int | None = None
    sections: Mapping[str, SectionBudget] = field(default_factory=dict[str, SectionBudget])
    """One entry per section cap in the budget."""

    def __str__(self) -> str:
        if self.input_tokens is None:
            return f"{fmt(self.used)} tokens (no budget)"
        return f"{fmt(self.used)} / {fmt(self.input_tokens)} tokens ({'ok' if self.ok else 'over'})"

    def to_dict(self) -> dict[str, Any]:
        """The wire shape (``input_tokens`` and ``remaining`` are ``None`` without a budget)."""
        return {
            "input_tokens": self.input_tokens,
            "used": self.used,
            "remaining": self.remaining,
            "ok": self.ok,
            "scope": self.scope,
            "sections": {k: {"used": v.used, "limit": v.limit, "ok": v.ok} for k, v in self.sections.items()},
        }


@dataclass(frozen=True, slots=True)
class Dropped:
    """One decision the budget fitting made. Ids are section ids, or ``catalog:<skill>`` for catalog entries."""

    id: str
    action: Literal["truncated", "shortened", "name_only", "dropped"]
    """``truncated`` and ``dropped`` apply to turn extras; ``shortened`` (first sentence) and ``name_only`` to
    catalog entries."""
    tokens_saved: int


@dataclass(frozen=True, slots=True)
class PromptPrefix:
    """Digests of the stable prefix."""

    static: str
    session: str
    """The last link of ``chain``."""
    chain: list[str]
    """The static digest, then one link per session section."""


@dataclass(frozen=True, repr=False, eq=False)
class Prompt:
    """The next request, as an immutable value. Build it with ``session.prompt()``; it does not change when the
    session does. ``repr(prompt)`` is ``prompt.explain()``.

    ::

        p = session.prompt("Where is A-1001?")
        p.tool_names, p.budget.ok, p.render("anthropic")
    """

    sections: list[Section]
    """Sections in render order (system tiers), then counted-only sections."""
    system: str
    """The system prompt: static, session and turn sections joined by blank lines."""
    tools: list[Tool[Any]]
    """Callable tools, in stable order (recorded and guarded)."""
    tool_names: list[str]
    stable_tool_names: list[str]
    """Tools callable from the cached prefix: built-ins, ambient, and tools of static and session-tier skills."""
    deferred_tool_names: list[str]
    """Bindable tools not yet bound, sorted: renderers that support deferral declare them up front."""
    deferred_tools: list[Tool[Any]]
    expose: Expose
    tokens: int
    budget: BudgetReport
    breakpoints: list[str]
    """Section ids after which a renderer should place cache markers: the last static and last session section."""
    prefix: PromptPrefix
    dropped: list[Dropped]
    """What the budget fitting cut, in decision order."""
    input: str | None
    messages: Sequence[object] | None
    counter: str
    """Name of the counter that produced the token counts."""
    session: Session
    """The session that built this prompt (live; the prompt's own fields are a snapshot)."""

    def render(self, provider: Provider | str, /, **options: Any) -> Any:  # noqa: ANN401 - a provider request shape
        """Render a provider request shape. Built in: ``anthropic``, ``openai``, ``gemini``, ``generic``.

        ::

            client.messages.create(model=model, max_tokens=1024, **p.render("anthropic"))
        """
        r = _RENDERERS.get(provider)
        if r is None:
            raise ContextError(
                "context.renderer_unknown",
                f'No renderer "{provider}". Built in: {", ".join(sorted(_RENDERERS))}; '
                "register others with register_renderer().",
            )
        return r(self, **options)

    def shares_prefix_with(self, other: Prompt) -> bool:
        """True when this prompt and ``other`` share a cacheable prefix: the same static tier, and one session tier
        is a prefix of the other (appending a skill keeps the cache; changing or reordering one does not)."""
        if self.prefix.static != other.prefix.static:
            return False
        a, b = sorted((self.prefix.chain, other.prefix.chain), key=len)
        return all(d == b[i] for i, d in enumerate(a))

    def raise_for_budget(self) -> Prompt:
        """Raise ``ContextBudgetExceeded`` if the prompt is over budget. Returns the prompt for chaining."""
        if self.budget.ok:
            return self
        over = [(k, s) for k, s in self.budget.sections.items() if not s.ok]
        limit = self.budget.input_tokens
        if limit is not None and self.budget.used > limit:
            caps = [f"{k} {fmt(s.used)}/{fmt(s.limit)}" for k, s in over]
            raise ContextBudgetExceeded(
                self.budget.used,
                limit,
                f"Also over in: {', '.join(caps)}." if caps else "What Context must send does not fit.",
            )
        sid, s = over[0]
        raise ContextBudgetExceeded(s.used, s.limit, f"The {sid} section is over its cap.")

    def explain(self) -> str:
        """A human table: one line per section with tokens, then tools, budget and what was dropped."""
        lines = [f"prompt ({self.counter})"]
        lines.extend(f"  {s.tier.ljust(10)} {s.id.ljust(32)} {fmt(s.tokens).rjust(8)}" for s in self.sections)
        deferred = f"  deferred: {len(self.deferred_tool_names)}" if self.deferred_tool_names else ""
        lines.append(f"  tools: {', '.join(self.tool_names) or '(none)'}{deferred}")
        lines.append(f"  budget: {self.budget}")
        lines.extend(f"  {d.action} {d.id} (saved {fmt(d.tokens_saved)})" for d in self.dropped)
        return "\n".join(lines)

    def __repr__(self) -> str:
        return self.explain()

    __str__ = __repr__

    def to_event(self) -> dict[str, Any]:
        """The ``context_assembly`` event for this prompt."""
        budget = self.session.options.budget
        event: dict[str, Any] = {"type": "context_assembly", "tokens": self.tokens}
        if budget is not None:
            event["budget"] = budget.to_wire()
        event["sections"] = [{"id": s.id, "tokens": s.tokens} for s in self.sections]
        if self.dropped:
            event["dropped"] = [d.id for d in self.dropped]
        event["cache_prefix_hash"] = self.prefix.session
        return event

    def to_dict(self) -> dict[str, Any]:
        """A JSON-safe summary (no tool functions), stable for snapshots and conformance vectors."""
        return {
            "sections": [s.to_dict() for s in self.sections],
            "system": self.system,
            "tool_names": list(self.tool_names),
            "stable_tool_names": list(self.stable_tool_names),
            "deferred_tool_names": list(self.deferred_tool_names),
            "tokens": self.tokens,
            "budget": self.budget.to_dict(),
            "breakpoints": list(self.breakpoints),
            "prefix": {"static": self.prefix.static, "session": self.prefix.session},
            "dropped": [{"id": d.id, "action": d.action, "tokens_saved": d.tokens_saved} for d in self.dropped],
        }


_MIN_TRUNCATE: Final = 32
_MAX_LINKS: Final = 10_000


def _extras_of(extra: Sequence[ExtraSection | Mapping[str, Any]] | Mapping[str, str] | None) -> list[ExtraSection]:
    if extra is None:
        return []
    if isinstance(extra, Mapping):
        return [ExtraSection(k, v) for k, v in extra.items()]
    out: list[ExtraSection] = []
    for x in extra:
        if isinstance(x, ExtraSection):
            out.append(x)
        else:
            m = x
            out.append(
                ExtraSection(
                    m["id"],
                    m["text"],
                    m.get("truncate", True) is not False,
                    m["priority"] if m.get("priority") is not None else 50,
                )
            )
    return out


def _unique(names: Sequence[str]) -> list[str]:
    return list(dict.fromkeys(names))


def _serialize(messages: Sequence[object]) -> str:
    """Messages as counted: ``stable_json``, or compact JSON for values it rejects (class instances)."""
    try:
        return stable_json(list(messages))
    except Exception:
        return json.dumps(list(messages), separators=(",", ":"), ensure_ascii=False, default=str)


def build_prompt(
    session: Session,
    view: SessionView,
    input: str | None,
    messages: Sequence[object] | None,
    extra: Sequence[ExtraSection | Mapping[str, Any]] | Mapping[str, str] | None,
) -> Prompt:
    """Build a prompt from a session's state. Pure: no events, no state changes.

    Fitting (DESIGN 6.4, as amended): skill sections are never dropped. When the total exceeds ``input_tokens`` or a
    section exceeds its cap, in this order:

    1. A turn extra over its own section cap is truncated to the cap (dropped if the cap is under 32 tokens).
    2. While over ``input_tokens``, each turn extra in turn (ascending priority, then the order given) is truncated
       to what still fits when that leaves it at least 32 tokens, else dropped. A second pass in the same order drops
       extras that are still in while the total is over (truncation markers can leave a few tokens over).
       ``truncate=False`` extras are never touched.
    3. Catalog entries (ascending skill priority, then name) shorten to their first sentence, then (second pass) to
       the name only, while the total or the catalog cap is exceeded.

    Whatever remains over is reported as ``budget.ok = False``.
    """
    plan, entries, derived = view.plan, view.entries, view.derived
    reg = session.registry
    opts = session.options
    count = opts.counter.count
    budget: ContextBudget | None = opts.budget
    expose = opts.expose
    dropped: dict[str, Dropped] = {}

    def note(sid: str, action: Literal["truncated", "shortened", "name_only", "dropped"], saved: int) -> None:
        prev = dropped.pop(sid, None)  # re-insert: entries are ordered by each id's last decision
        dropped[sid] = Dropped(sid, action, (prev.tokens_saved if prev else 0) + saved)

    # ---- tools
    visible = derived.visible
    index = {t.name: t for t in session.tools}
    deferred_names = [n for n in plan.bindable if n not in derived.visible_set]
    builtins = {b["name"]: b for b in plan.builtins}

    def schema_of(n: str) -> ToolSchema:
        return builtins[n] if n in builtins else tool_schema(reg.tools[n])

    # ---- system sections
    sections: list[Section] = []
    if plan.instructions:
        sections.append(Section("instructions", "static", plan.instructions_tokens, True, plan.instructions))
    for e in plan.statics:
        s = reg.get(e.name)
        sections.append(Section(f"skill:{e.name}", "static", e.tokens, True, skill_section(s), s.priority))
    catalog_idx = -1
    if plan.catalog is not None:
        catalog_idx = len(sections)
        sections.append(Section("catalog", "static", count(plan.catalog), True, plan.catalog))
    for e in entries:
        if e.tier != "session":
            continue
        s = reg.get(e.name)
        sections.append(Section(f"skill:{e.name}", "session", e.tokens, True, skill_section(s), s.priority))
    extras = _extras_of(extra)
    seen = {s.id for s in sections}
    for x in extras:
        if x.id in seen:
            raise ContextError(
                "context.section_duplicate",
                f'Extra section id "{x.id}" is used twice or collides with a built-in section.',
            )
        seen.add(x.id)
        text = normalize_text(x.text)
        sections.append(Section(x.id, "turn", count(text), x.truncate is False, text, x.priority))

    # ---- counted-only sections
    if messages is None:
        for e in entries:
            if e.tier == "transcript":
                sections.append(
                    Section(f"skill:{e.name}", "transcript", e.tokens, True, None, reg.get(e.name).priority)
                )
        # Instructions of skills since evicted or unloaded are still in the conversation.
        if view.sent_tokens > 0:
            sections.append(Section("sent", "transcript", view.sent_tokens, True))
    else:
        sections.append(Section("messages", "request", count(_serialize(messages)), True))
    if input is not None:
        sections.append(Section("input", "request", count(input), True))
    sections.append(Section("tools", "request", derived.tools_tokens, True))

    # ---- fit to budget
    def total() -> int:
        return sum(x.tokens for x in sections)

    limit = budget.input_tokens if budget else None
    caps: Mapping[str, int] = (budget.sections or {}) if budget else {}

    def over_by() -> int:
        return 0 if limit is None else total() - limit

    def find(sid: str) -> int:
        return next((i for i, s in enumerate(sections) if s.id == sid), -1)

    def cut(i: int, cap: int) -> None:
        sec = sections[i]
        text = truncate_text(cast("str", sec.text), cap, count)
        tokens = count(text)
        if tokens >= sec.tokens:
            return
        note(sec.id, "truncated", sec.tokens - tokens)
        sections[i] = replace(sec, text=text, tokens=tokens)

    def drop(i: int) -> None:
        sec = sections[i]
        note(sec.id, "dropped", sec.tokens)
        del sections[i]

    flexible = [
        x.id
        for _, x in sorted(
            ((i, x) for i, x in enumerate(extras) if x.truncate is not False), key=lambda p: (p[1].priority, p[0])
        )
    ]
    for sid in flexible:
        cap = caps.get(sid)
        i = find(sid)
        if cap is None or i < 0 or sections[i].tokens <= cap:
            continue
        if cap >= _MIN_TRUNCATE:
            cut(i, cap)
        else:
            drop(i)
    for sid in flexible:
        if over_by() <= 0:
            break
        i = find(sid)
        if i < 0:
            continue
        target = sections[i].tokens - over_by()
        if target >= _MIN_TRUNCATE:
            cut(i, target)
        else:
            drop(i)
    for sid in flexible:
        if over_by() <= 0:
            break
        i = find(sid)
        if i >= 0:
            drop(i)

    def catalog_over() -> bool:
        return catalog_idx >= 0 and caps.get("catalog") is not None and sections[catalog_idx].tokens > caps["catalog"]

    if catalog_idx >= 0 and not plan.search_mode and (over_by() > 0 or catalog_over()):
        levels: dict[str, CatalogLevel] = {}
        order = sorted(plan.loadable, key=lambda s: (s.priority, s.name))
        for level in ("sentence", "name"):
            for s in order:
                if over_by() <= 0 and not catalog_over():
                    break
                levels[s.name] = level
                sec = sections[catalog_idx]
                text = f"{render_catalog(plan.loadable, levels)}\n{catalog_usage(opts.tool_name)}"
                tokens = count(text)
                if tokens < sec.tokens:
                    note(f"catalog:{s.name}", "shortened" if level == "sentence" else "name_only", sec.tokens - tokens)
                    sections[catalog_idx] = replace(sec, text=text, tokens=tokens)

    # ---- report
    used = total()
    report: dict[str, SectionBudget] = {}
    for sid, cap in caps.items():
        u = sum(
            s.tokens
            for s in sections
            if (s.id.startswith("skill:") if sid == "skills" else s.id == sid or s.id.startswith(f"{sid}:"))
        )
        report[sid] = SectionBudget(u, cap, u <= cap)
    ok = (limit is None or used <= limit) and all(s.ok for s in report.values())
    budget_report = BudgetReport(
        used=used,
        ok=ok,
        scope="context" if messages is None else "request",
        input_tokens=limit,
        remaining=None if limit is None else limit - used,
        sections=report,
    )

    # ---- system text, cache breakpoints and prefix digests
    system = "\n\n".join(s.text for s in sections if s.text)
    statics = [s for s in sections if s.tier == "static"]
    session_tier = [s for s in sections if s.tier == "session"]
    append_only = expose in ("bound", "auto")
    stable_tools = [*(b["name"] for b in plan.builtins), *reg.ambient]
    for e in plan.statics:
        stable_tools.extend(reg.get(e.name).tools)
    declared = _unique(stable_tools) if append_only else _unique([*stable_tools, *plan.bindable])
    static_text = "\n\n".join(s.text for s in statics if s.text)
    static_digest = plan.static_digests.get(static_text)
    if static_digest is None:
        static_digest = jcs_digest({"system": static_text, "tools": [schema_of(n) for n in declared]})
        plan.static_digests[static_text] = static_digest
    chain = [static_digest]
    for sec in session_tier:
        skill = reg.get(sec.id.removeprefix("skill:"))
        prev = chain[-1]
        key = f"{prev}\u0000{skill.name}"
        d = plan.chain_digests.get(key)
        if d is None:
            d = jcs_digest(
                {"prev": prev, "text": sec.text, "tools": [schema_of(n) for n in skill.tools] if append_only else []}
            )
            if len(plan.chain_digests) > _MAX_LINKS:
                plan.chain_digests.clear()
            plan.chain_digests[key] = d
        chain.append(d)
    for e in entries:
        if e.tier == "session":
            stable_tools.extend(reg.get(e.name).tools)

    return Prompt(
        sections=sections,
        system=system,
        tools=[index[n] for n in visible],
        tool_names=list(visible),
        stable_tool_names=_unique(stable_tools),
        deferred_tool_names=deferred_names,
        deferred_tools=[index[n] for n in deferred_names],
        expose=expose,
        tokens=used,
        budget=budget_report,
        breakpoints=[
            x for x in (statics[-1].id if statics else None, session_tier[-1].id if session_tier else None) if x
        ],
        prefix=PromptPrefix(static_digest, chain[-1], chain),
        dropped=list(dropped.values()),
        input=input,
        messages=messages,
        counter=opts.counter.name,
        session=session,
    )
