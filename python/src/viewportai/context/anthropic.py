"""Anthropic Messages API, for your own tool-use loop (``anthropic``). The registry is shared; the session is rebuilt
from your ``messages`` on every call (the transcript is the state)::

    from viewportai.context.anthropic import with_skills

    ctx = with_skills(skills)
    messages = [{"role": "user", "content": "My order A-1001 arrived damaged."}]
    while True:
        res = await client.messages.create(model=model, max_tokens=1024, **await ctx.request(messages))
        messages.append({"role": "assistant", "content": [b.model_dump() for b in res.content]})
        if res.stop_reason != "tool_use":
            break
        messages.append({"role": "user", "content": await ctx.tool_results(messages)})

Under ``expose="deferred"`` (what ``auto`` means here) every bindable tool is declared up front with ``defer_loading``,
and a ``load_skill`` result carries ``tool_reference`` blocks for the tools it binds, so the tools array and the cached
prefix never change as skills load. Router and trigger loads are not in the transcript: pass ``state=`` (see
``viewportai.context._loop``).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from ._loop import HostLoop
from ._shapes import as_list, as_map, to_plain
from .render.anthropic import anthropic_tool_result, render_anthropic

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from .prompt import ExtraSection
    from .registry import SkillRegistry
    from .session import Session, SessionState

__all__ = ["AnthropicSkills", "with_skills"]


def _answered(messages: Sequence[object]) -> set[str]:
    """Ids of ``tool_use`` blocks that already have a ``tool_result``."""
    ids: set[str] = set()
    for m in messages:
        msg = as_map(to_plain(m))
        blocks = as_list(msg.get("content")) if msg is not None else None
        for b in blocks or []:
            block = as_map(b)
            if block is not None and block.get("type") == "tool_result" and isinstance(block.get("tool_use_id"), str):
                ids.add(block["tool_use_id"])
    return ids


class AnthropicSkills:
    """Two calls for a Messages API tool-use loop, plus ``session`` for inspection."""

    def __init__(
        self,
        registry: SkillRegistry,
        *,
        cache_ttl: Literal["5m", "1h"] | None = None,
        expose: Literal["auto", "bound", "deferred", "allowed"] | None = None,
        cache: bool = True,
    ) -> None:
        self.registry = registry
        self._loop = HostLoop(registry, _answered)
        self._cache_ttl: Literal["5m", "1h"] | None = cache_ttl
        self._expose: Literal["auto", "bound", "deferred", "allowed"] | None = expose
        self._cache = cache

    async def request(
        self,
        messages: Sequence[object],
        *,
        state: SessionState | Mapping[str, Any] | None = None,
        extra: Sequence[ExtraSection] | Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """``system``, ``tools`` and ``messages`` for ``messages.create``, with cache markers. Spread it into the
        request: ``client.messages.create(model=..., max_tokens=..., **await ctx.request(messages))``."""
        prompt = await self._loop.prompt(messages, state, extra)
        r = render_anthropic(prompt, cache_ttl=self._cache_ttl, expose=self._expose, cache=self._cache)
        r.setdefault("messages", [])
        return r

    async def tool_results(
        self, messages: Sequence[object], *, state: SessionState | Mapping[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        """Run the last assistant message's ``tool_use`` blocks (every one without a ``tool_result`` yet), in order,
        and return the ``tool_result`` blocks for the next user message. Unbound tools are refused with a message,
        never run."""
        expose = self._expose or self.registry.options.expose
        mode: Literal["bound", "deferred"] = "bound" if expose in ("bound", "allowed") else "deferred"
        results = await self._loop.run(messages, state)
        return [anthropic_tool_result(r.result, r.call.id or "", expose=mode) for r in results]

    async def session(
        self, messages: Sequence[object], *, state: SessionState | Mapping[str, Any] | None = None
    ) -> Session:
        """The session as of these messages, for inspection (``loaded_names``, ``prompt().budget``) or saving
        ``state``."""
        return await self._loop.prepare(messages, state)


def with_skills(
    registry: SkillRegistry,
    *,
    cache_ttl: Literal["5m", "1h"] | None = None,
    expose: Literal["auto", "bound", "deferred", "allowed"] | None = None,
    cache: bool = True,
) -> AnthropicSkills:
    """A Messages API tool-use loop helper for a registry. Safe to create once at module scope. The keyword options are
    the Anthropic render options (``cache_ttl``, ``expose``, ``cache``)."""
    return AnthropicSkills(registry, cache_ttl=cache_ttl, expose=expose, cache=cache)
