"""OpenAI Responses API (or Chat Completions), for your own tool-use loop (``openai``). The registry is shared; the
session is rebuilt from your conversation on every call (the transcript is the state)::

    from viewportai.context.openai import with_skills

    ctx = with_skills(skills)
    conversation = [{"role": "user", "content": "My order A-1001 arrived damaged."}]
    while True:
        res = await client.responses.create(model=model, **await ctx.request(conversation))
        conversation.extend(item.model_dump() for item in res.output)
        results = await ctx.tool_results(conversation)
        if not results:
            break
        conversation.extend(results)

``expose="allowed"`` declares every bindable tool in a stable order and restricts with ``tool_choice``
``allowed_tools``, so the cached prefix survives skill loads; the default (``bound``) sends only bound tools. Router
and trigger loads are not in the transcript: pass ``state=`` (see ``viewportai.context._loop``).
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from ._loop import HostLoop
from ._shapes import as_map, to_plain
from .render.openai import render_openai

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

    from .prompt import ExtraSection
    from .registry import SkillRegistry
    from .session import Session, SessionState

__all__ = ["OpenAISkills", "with_skills"]


def _answered(conversation: Sequence[object]) -> set[str]:
    """Call ids that already have an output: Responses ``function_call_output`` items and Chat ``tool`` messages."""
    ids: set[str] = set()
    for m in conversation:
        item = as_map(to_plain(m))
        if item is None:
            continue
        if item.get("type") == "function_call_output" and isinstance(item.get("call_id"), str):
            ids.add(item["call_id"])
        if item.get("role") == "tool" and isinstance(item.get("tool_call_id"), str):
            ids.add(item["tool_call_id"])
    return ids


class OpenAISkills:
    """Two calls for a tool-use loop, plus ``session`` for inspection."""

    def __init__(
        self,
        registry: SkillRegistry,
        *,
        api: Literal["responses", "chat"] = "responses",
        expose: Literal["auto", "bound", "deferred", "allowed"] | None = None,
        cache_key: bool = False,
    ) -> None:
        self.registry = registry
        self._loop = HostLoop(registry, _answered)
        self._api: Literal["responses", "chat"] = api
        self._expose: Literal["auto", "bound", "deferred", "allowed"] | None = expose
        self._cache_key = cache_key

    async def request(
        self,
        conversation: Sequence[object],
        *,
        state: SessionState | Mapping[str, Any] | None = None,
        extra: Sequence[ExtraSection] | Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """Request fields to spread into ``responses.create`` (``instructions``, ``tools``, ``input``, ``tool_choice``
        under ``allowed``) or ``chat.completions.create`` (``messages``, ``tools``)."""
        prompt = await self._loop.prompt(conversation, state, extra)
        return render_openai(prompt, api=self._api, expose=self._expose, cache_key=self._cache_key)

    async def tool_results(
        self, conversation: Sequence[object], *, state: SessionState | Mapping[str, Any] | None = None
    ) -> list[dict[str, Any]]:
        """Run every function call in the conversation that has no output yet, in order, and return the items to
        append. Empty when there is nothing to run (the model answered). Unbound tools are refused with a message,
        never run."""
        results = await self._loop.run(conversation, state)
        if self._api == "chat":
            return [{"role": "tool", "tool_call_id": r.call.id, "content": r.result.content} for r in results]
        return [{"type": "function_call_output", "call_id": r.call.id, "output": r.result.content} for r in results]

    async def session(
        self, conversation: Sequence[object], *, state: SessionState | Mapping[str, Any] | None = None
    ) -> Session:
        """The session as of this conversation, for inspection or saving ``state``."""
        return await self._loop.prepare(conversation, state)


def with_skills(
    registry: SkillRegistry,
    *,
    api: Literal["responses", "chat"] = "responses",
    expose: Literal["auto", "bound", "deferred", "allowed"] | None = None,
    cache_key: bool = False,
) -> OpenAISkills:
    """A tool-use loop helper for a registry. Safe to create once at module scope. The keyword options are the OpenAI
    render options (``api``, ``expose``, ``cache_key``)."""
    return OpenAISkills(registry, api=api, expose=expose, cache_key=cache_key)
