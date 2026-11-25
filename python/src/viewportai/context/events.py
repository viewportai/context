"""Events Context emits: ``skill_load``, ``skill_unload`` and ``context_assembly``.

They are core trajectory events (``viewportai.core.SkillLoadEvent`` and friends). Context builds them as plain dicts
in the wire shape, hands them to the ambient sink (or the explicit ``sink``), then to the ``on_event`` listener.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import Any, Literal, Protocol, TypeAlias

from viewportai.core import SinkLike, emit

__all__ = [
    "ContextEvent",
    "ContextEventListener",
    "LoadStatus",
    "Via",
    "publish",
    "skill_load_event",
    "skill_unload_event",
]

Via = Literal["always", "model", "router", "trigger", "requires", "manual"]
"""How a skill entered the session. An open string in core's trajectory schema; these are the values Context writes."""

LoadStatus = Literal["loaded", "already_loaded", "over_budget", "not_found", "not_allowed"]
"""The outcome of one load attempt."""

ContextEvent: TypeAlias = Mapping[str, Any]
"""One Context event in wire shape: ``{"type": "skill_load", "skill": ..., "tools": [...], "tokens": ...}``."""

ContextEventListener = Callable[[ContextEvent], None]
"""A listener for Context events: ``skills.configure(on_event=events.append)``."""


class EventTarget(Protocol):
    """Where a session sends events: an explicit sink, then a listener."""

    @property
    def sink(self) -> SinkLike | None: ...

    @property
    def on_event(self) -> ContextEventListener | None: ...


def skill_load_event(
    *,
    skill: str,
    tools: Sequence[str],
    tokens: int,
    via: Via,
    status: LoadStatus,
    hash: str = "",
    evicted: Sequence[str] = (),
) -> dict[str, Any]:
    """Core ``SkillLoadEvent``. One per skill per load attempt: dependencies first (``via="requires"``), then the
    requested skill. ``tokens`` is what that skill added: its content as placed plus the schemas of the tools it newly
    bound, so the events of one load sum to ``LoadResult.tokens``."""
    event: dict[str, Any] = {
        "type": "skill_load",
        "skill": skill,
        "tools": list(tools),
        "tokens": tokens,
        "via": via,
        "status": status,
    }
    if hash:
        event["hash"] = hash
    if evicted:
        event["evicted"] = list(evicted)
    return event


def skill_unload_event(skill: str, reason: Literal["evicted", "manual", "dependency"]) -> dict[str, Any]:
    """Core ``SkillUnloadEvent``. ``reason`` is ``manual`` (code), ``evicted`` (budget) or ``dependency`` (no longer
    required)."""
    return {"type": "skill_unload", "skill": skill, "reason": reason}


def publish(target: EventTarget, event: ContextEvent) -> None:
    """Emit to the explicit sink (or every ambient sink in scope), then to the listener. Errors are not swallowed
    (FOUNDATIONS 6): every receiver gets the event, then the first failure is re-raised, as core does."""
    failure: Exception | None = None
    try:
        emit(event, sink=target.sink)
    except Exception as err:
        failure = err
    listener = target.on_event
    if listener is not None:
        try:
            listener(event)
        except Exception as err:
            failure = failure or err
    if failure is not None:
        raise failure
