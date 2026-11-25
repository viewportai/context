"""The router protocol and the by-name registry config refers to."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Protocol, runtime_checkable

from viewportai.core import did_you_mean

from ..errors import ContextError, suggest
from .keyword import keyword_router

if TYPE_CHECKING:
    from ..skill import Skill

__all__ = ["Router", "RouterFactory", "register_router", "resolve_router", "router"]


@runtime_checkable
class Router(Protocol):
    """Picks skills for an input before the first model call. A sync router runs inside ``prompt()``; an async one
    needs ``await session.prepare(input)`` first.

    ::

        class ByPrefix:
            name = "prefix"
            def route(self, input, candidates):
                return [s.name for s in candidates if input.startswith(s.name)]
    """

    @property
    def name(self) -> str:
        """Shown in errors."""
        ...

    def route(self, input: str, candidates: Sequence[Skill]) -> Sequence[str] | Awaitable[Sequence[str]]:
        """Names of the candidates to load for ``input``."""
        ...


RouterFactory = Callable[[str | None], Router]
"""Builds a router from the text after the colon in ``"name:arg"``."""


def _keyword(arg: str | None) -> Router:
    if arg is None:
        return keyword_router()
    try:
        n = int(arg)
    except ValueError:
        n = 0
    if n < 1:
        raise ContextError(
            "context.router_invalid", f'Router "keyword:{arg}": the argument must be a positive integer.'
        )
    return keyword_router(top_k=n)


_FACTORIES: dict[str, RouterFactory] = {"keyword": _keyword}


def register_router(name: str, factory: RouterFactory) -> None:
    """Register a router by name so config can refer to it (``router="mine"``). Built in: ``keyword``
    (``keyword:<top_k>``)."""
    _FACTORIES[name] = factory


def router(name: str) -> Callable[[RouterFactory], RouterFactory]:
    """Decorator form of ``register_router``::

    @context.router("prefix")
    def prefix(arg):
        return ByPrefix()
    """

    def decorate(factory: RouterFactory) -> RouterFactory:
        register_router(name, factory)
        return factory

    return decorate


def resolve_router(spec: str | Router | None, factories: Mapping[str, RouterFactory] | None = None) -> Router | None:
    """Resolve ``"name"`` or ``"name:arg"`` (or pass a router through). Scoped ``factories`` win over global
    registrations."""
    if spec is None or not isinstance(spec, str):
        return spec
    name, sep, arg = spec.partition(":")
    scoped = factories or {}
    factory = scoped.get(name) or _FACTORIES.get(name)
    if factory is None:
        known = sorted({*_FACTORIES, *scoped})
        hint = did_you_mean(name, known)
        raise ContextError(
            "context.router_unknown",
            f'Unknown router "{name}".{suggest(hint)} Known: {", ".join(known)}.',
        )
    return factory(arg if sep else None)
