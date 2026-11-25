"""Token counters: the protocol, the memoizing wrapper and the by-name registry config refers to."""

from __future__ import annotations

import threading
from collections.abc import Awaitable, Callable, Mapping, Sequence
from typing import Any, Final, NotRequired, Protocol, TypedDict, runtime_checkable

from viewportai.core import did_you_mean, stable_json

from ..errors import ContextError, suggest
from .estimate import TOOL_OVERHEAD, estimate_tokens

__all__ = [
    "TOOL_OVERHEAD",
    "CounterClients",
    "CounterFactory",
    "TokenCounter",
    "ToolSchema",
    "count_tool",
    "counter",
    "estimate",
    "memoized",
    "register_counter",
    "resolve_counter",
    "tool_text",
]


class ToolSchema(TypedDict):
    """The parts of a tool a model sees, as counted for the budget."""

    name: str
    input_schema: Mapping[str, Any]
    description: NotRequired[str | None]


@runtime_checkable
class TokenCounter(Protocol):
    """Counts tokens. Synchronous on purpose: ``session.prompt()`` is pure and does no IO.

    Counters that need IO implement an optional ``async def warm(texts)``, which ``aload_skills`` awaits once with
    every stable text, and an optional ``count_tool(tool)`` (default: ``count(tool_text(tool)) + TOOL_OVERHEAD``)::

        class Words:
            name = "words"
            def count(self, text: str) -> int:
                return len(text.split())
    """

    @property
    def name(self) -> str:
        """Shown in ``prompt.explain()`` and lint messages, for example ``estimate`` or ``tiktoken:o200k_base``."""
        ...

    def count(self, text: str) -> int:
        """Tokens in ``text``."""
        ...


def tool_text(tool: ToolSchema) -> str:
    """The text a tool definition is counted as: ``stable_json({description, input_schema, name})``."""
    return stable_json(
        {"description": tool.get("description") or "", "input_schema": tool["input_schema"], "name": tool["name"]}
    )


def count_tool(counter: TokenCounter, tool: ToolSchema) -> int:
    """Count a tool definition with ``counter.count_tool``, or its stable JSON plus ``TOOL_OVERHEAD``."""
    custom: Any = getattr(counter, "count_tool", None)
    if custom is not None:
        return int(custom(tool))
    return counter.count(tool_text(tool)) + TOOL_OVERHEAD


class _Estimate:
    name = "estimate"

    def count(self, text: str) -> int:
        return estimate_tokens(text)

    def __repr__(self) -> str:
        return "Estimate()"


_ESTIMATE: Final = _Estimate()


def estimate() -> TokenCounter:
    """The default counter: deterministic, dependency free, pinned by ``spec/conformance/estimate``.

    ::

        load_skills("skills", counter=counters.estimate())
    """
    return _ESTIMATE


class _Memoized:
    """A counter that remembers counts by text (counts are pure functions of the text)."""

    def __init__(self, inner: TokenCounter, max_entries: int) -> None:
        self.name = inner.name
        self._inner = inner
        self._max = max_entries
        self._cache: dict[str, int] = {}
        self._lock = threading.Lock()
        custom: Any = getattr(inner, "count_tool", None)
        if custom is not None:
            self.count_tool: Callable[[ToolSchema], int] = custom
        warm: Any = getattr(inner, "warm", None)
        if warm is not None:
            self._inner_warm: Callable[[Sequence[str]], Awaitable[None]] = warm
            self.warm = self._warm

    def count(self, text: str) -> int:
        hit = self._cache.get(text)
        if hit is not None:
            return hit
        n = self._inner.count(text)
        with self._lock:
            if len(self._cache) >= self._max:
                self._cache.pop(next(iter(self._cache)), None)
            self._cache[text] = n
        return n

    async def _warm(self, texts: Sequence[str]) -> None:
        # Counts taken before warming (estimates) must never stick.
        await self._inner_warm(texts)
        with self._lock:
            self._cache.clear()


def memoized(counter: TokenCounter, max_entries: int = 20_000) -> TokenCounter:
    """Memoize a counter by text. ``warm()`` passes through and clears the memo. Memoizing twice is a no-op."""
    if isinstance(counter, _Memoized):
        return counter
    return _Memoized(counter, max_entries)


class CounterClients(TypedDict, total=False):
    """Clients the remote counters accept: the official SDK clients (sync or async)."""

    anthropic: Any
    openai: Any
    gemini: Any


CounterFactory = Callable[[str | None, CounterClients], TokenCounter]
"""Builds a counter from the text after the colon in ``"name:arg"`` and the registered clients."""

_FACTORIES: dict[str, CounterFactory] = {"estimate": lambda _arg, _clients: _ESTIMATE}


def register_counter(name: str, factory: CounterFactory) -> None:
    """Register a counter by name so config can refer to it (``counter="mine"`` or ``"mine:arg"``). Built in:
    ``estimate``, ``tiktoken:<encoding>``, ``anthropic:<model>``, ``openai:<model>``, ``gemini:<model>``,
    ``gemini-local:<model>``."""
    _FACTORIES[name] = factory


def counter(name: str) -> Callable[[CounterFactory], CounterFactory]:
    """Decorator form of ``register_counter``::

    @context.counter("chars")
    def chars(arg, clients):
        return CharCounter()
    """

    def decorate(factory: CounterFactory) -> CounterFactory:
        register_counter(name, factory)
        return factory

    return decorate


def resolve_counter(
    spec: str | TokenCounter | None,
    *,
    factories: Mapping[str, CounterFactory] | None = None,
    clients: CounterClients | None = None,
) -> TokenCounter:
    """Resolve ``"name"`` or ``"name:arg"`` (or pass a counter through). Scoped ``factories`` win over global
    registrations. Raises ``context.counter_unknown`` for unknown names."""
    if spec is None:
        return _ESTIMATE
    if not isinstance(spec, str):
        return spec
    name, sep, arg = spec.partition(":")
    scoped = factories or {}
    factory = scoped.get(name) or _FACTORIES.get(name)
    if factory is None:
        known = sorted({*_FACTORIES, *scoped})
        hint = did_you_mean(name, known)
        raise ContextError(
            "context.counter_unknown",
            f'Unknown token counter "{name}".{suggest(hint)} Known: {", ".join(known)}.',
        )
    return factory(arg if sep else None, clients or {})
