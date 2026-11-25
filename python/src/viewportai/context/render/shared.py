"""Pieces every renderer shares."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal, cast

if TYPE_CHECKING:
    from collections.abc import Callable

    from viewportai.core import Tool

    from ..prompt import Prompt

__all__ = ["conversation", "deferred_layout", "json_tool", "system_tiers"]


def json_tool(t: Tool[Any]) -> dict[str, Any]:
    """A tool as JSON: what a provider sees, plus provider-specific options."""
    out: dict[str, Any] = {
        "name": t.name,
        "description": t.description or "",
        "input_schema": dict(t.input_schema),
    }
    if t.provider_options is not None:
        out["provider_options"] = dict(t.provider_options)
    return out


def provider_options(j: dict[str, Any], provider: str) -> dict[str, Any]:
    """The options a tool carries for one provider (``{}`` when none)."""
    return dict(cast("dict[str, Any]", j.get("provider_options", {})).get(provider) or {})


def system_tiers(p: Prompt) -> list[tuple[Literal["static", "session", "turn"], str]]:
    """System text split at the cache tiers: static, session, turn. Empty tiers are omitted."""
    out: list[tuple[Literal["static", "session", "turn"], str]] = []
    for tier in ("static", "session", "turn"):
        text = "\n\n".join(s.text for s in p.sections if s.tier == tier and s.text)
        if text:
            out.append((tier, text))
    return out


def deferred_layout(p: Prompt) -> tuple[list[Tool[Any]], list[Tool[Any]]]:
    """Tools to declare when deferral is supported: everything callable from the cached prefix (built-ins, ambient,
    static and session-tier skill tools) in prompt order, then every other bindable tool, deferred, sorted by name.
    Tools the model loads through load_skill stay deferred and are surfaced in the transcript, so the declared array
    never changes when the model loads a skill. With no eager tool, nothing can surface a deferred one, so none is
    declared (a request whose tools are all deferred is invalid). Returns ``(eager, deferred)``."""
    stable = set(p.stable_tool_names)
    eager = [t for t in p.tools if t.name in stable]
    if not eager:
        return eager, []
    deferred = sorted([*(t for t in p.tools if t.name not in stable), *p.deferred_tools], key=lambda t: t.name)
    return eager, deferred


def conversation(p: Prompt, user: Callable[[str], object]) -> list[object] | None:
    """The conversation to send: the prompt's ``messages`` (already in the provider's shape) then ``input`` as the
    last user message, built by ``user``. ``None`` when the prompt has neither."""
    if p.messages is None and p.input is None:
        return None
    return [*(p.messages or ()), *([user(p.input)] if p.input is not None else [])]
