"""The provider-neutral half of the Anthropic and OpenAI host-loop helpers.

The session is rebuilt from the conversation on every call (the transcript is the state). Loads that are not in the
transcript (code loads, router and trigger picks) travel in ``state``: Python lists cannot be weak-referenced, so the
helpers do not remember anything between calls. Save ``(await ctx.session(messages)).state`` after the first turn and
pass it as ``state=`` on later calls.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

from ._shapes import as_list, as_map, to_plain
from .transcript import FoundCall, find_tool_calls

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

    from .prompt import ExtraSection, Prompt
    from .registry import SkillRegistry
    from .session import Session, SessionState, ToolResult

__all__ = ["HostLoop", "LoopResult"]


@dataclass(frozen=True, slots=True)
class LoopResult:
    """One pending call and what ``session.dispatch`` returned for it."""

    call: FoundCall
    result: ToolResult


def user_text(m: object) -> str | None:
    """The text of a user message, or ``None`` when it is not one (or only carries tool results)."""
    msg = as_map(to_plain(m))
    if msg is None or msg.get("role") != "user":
        return None
    content = msg.get("content")
    if isinstance(content, str):
        return content
    blocks = as_list(content)
    if blocks is None:
        return None
    parts: list[str] = []
    for b in blocks:
        block = as_map(b)
        if block is not None and block.get("type") in ("text", "input_text") and isinstance(block.get("text"), str):
            parts.append(block["text"])
    return "\n".join(parts) or None


class HostLoop:
    """Builds sessions and prompts from a conversation, and runs its pending tool calls."""

    def __init__(self, registry: SkillRegistry, answered: Callable[[Sequence[object]], set[str]]) -> None:
        self.registry = registry
        self._answered = answered

    async def prepare(self, messages: Sequence[object], state: SessionState | Mapping[str, Any] | None) -> Session:
        """The session for the next request: the transcript replayed on top of the given state, then triggers and the
        router run for a new user turn."""
        session = self.registry.session(state=state, messages=messages)
        text = user_text(messages[-1]) if messages else None
        if text is not None:
            await session.prepare(text)
        return session

    async def prompt(
        self,
        messages: Sequence[object],
        state: SessionState | Mapping[str, Any] | None,
        extra: Sequence[ExtraSection] | Mapping[str, str] | None,
    ) -> Prompt:
        """The prompt for the next request, with the conversation as its messages."""
        session = await self.prepare(messages, state)
        return session.prompt(None, messages=messages, extra=extra)

    async def run(self, messages: Sequence[object], state: SessionState | Mapping[str, Any] | None) -> list[LoopResult]:
        """Run every tool call in the transcript that has no result yet, in order, through ``session.dispatch`` on a
        session rebuilt from the messages before them (so a ``load_skill`` among them applies live, with its event)."""
        done = self._answered(messages)
        cut = len(messages)
        pending: list[FoundCall] = []
        for i, m in enumerate(messages):
            for c in find_tool_calls([m]):
                if c.id is None or c.id in done:
                    continue
                if not pending:
                    cut = i
                pending.append(c)
        if not pending:
            return []
        session = await self.prepare(messages[:cut], state)
        return [LoopResult(c, await session.dispatch(c.name, c.args, call_id=c.id)) for c in pending]
