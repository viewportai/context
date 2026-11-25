"""Pydantic AI adapter (``pydantic-ai`` 2.x): a toolset that grows as skills load.

::

    from viewportai.context.pydantic_ai import with_skills

    agent = Agent(model, toolsets=[with_skills(skills)])
    result = await agent.run("My order A-1001 arrived damaged.")

The toolset is an ``AbstractToolset`` whose ``get_tools`` and ``get_instructions`` run on every model step (the same
per-step mechanism ``DynamicToolset(per_run_step=True)`` builds on, without rebuilding an inner toolset each step). On
each step it rebuilds the ``Session`` from ``ctx.messages`` (the transcript is the state), yields ``load_skill`` plus
the currently bound tools, and contributes Context's system prompt as instructions. Loads that are not in the
transcript (code loads, router and trigger picks) come from ``state_from``: ``lambda ctx: ctx.deps.skills_state``.
Needs ``pip install viewport-context[pydantic-ai]``.
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

try:
    from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, UserPromptPart
    from pydantic_ai.tools import ToolDefinition
    from pydantic_ai.toolsets import AbstractToolset
    from pydantic_ai.toolsets.abstract import ToolsetTool
    from pydantic_core import SchemaValidator, core_schema
except ImportError as err:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        'viewportai.context.pydantic_ai needs Pydantic AI: pip install "viewport-context[pydantic-ai]"'
    ) from err


if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from .registry import SkillRegistry
    from .session import Session, SessionState

__all__ = ["SkillsToolset", "with_skills"]

_ANY = SchemaValidator(schema=core_schema.any_schema())


def _plain(messages: list[Any]) -> list[dict[str, Any]]:
    """Pydantic AI messages as the plain dicts the transcript reader understands."""
    out: list[dict[str, Any]] = []
    for m in messages:
        if isinstance(m, ModelResponse):
            parts = [
                {"part_kind": "tool-call", "tool_name": p.tool_name, "tool_call_id": p.tool_call_id, "args": p.args}
                for p in m.parts
                if isinstance(p, ToolCallPart)
            ]
            out.append({"role": "assistant", "parts": parts})
        elif isinstance(m, ModelRequest):
            text = "\n".join(p.content for p in m.parts if isinstance(p, UserPromptPart) and isinstance(p.content, str))
            out.append({"role": "user", "content": text} if text else {"role": "user", "content": []})
    return out


def _user_text(messages: list[Any]) -> str | None:
    for m in reversed(messages):
        if isinstance(m, ModelRequest):
            parts = [p.content for p in m.parts if isinstance(p, UserPromptPart) and isinstance(p.content, str)]
            return "\n".join(parts) if parts else None
        return None
    return None


class SkillsToolset(AbstractToolset[Any]):
    """The toolset ``with_skills`` returns."""

    def __init__(
        self,
        registry: SkillRegistry,
        *,
        state_from: Callable[[Any], SessionState | Mapping[str, Any] | None] | None = None,
        toolset_id: str = "viewport-skills",
    ) -> None:
        self.registry = registry
        self._state_from = state_from
        self._id = toolset_id

    @property
    def id(self) -> str | None:
        return self._id

    def _session(self, ctx: Any, messages: list[Any]) -> Session:
        state = self._state_from(ctx) if self._state_from is not None else None
        return self.registry.session(state=state, messages=_plain(messages))

    async def _step_session(self, ctx: Any) -> Session:
        session = self._session(ctx, list(ctx.messages))
        text = _user_text(list(ctx.messages))
        if text is not None:
            await session.prepare(text)
        return session

    async def get_tools(self, ctx: Any) -> dict[str, ToolsetTool[Any]]:
        session = await self._step_session(ctx)
        by_name = {t.name: t for t in session.tools}
        out: dict[str, ToolsetTool[Any]] = {}
        for name in session.visible_tool_names:
            t = by_name[name]
            out[name] = ToolsetTool(
                toolset=self,
                tool_def=ToolDefinition(
                    name=name, description=t.description, parameters_json_schema=dict(t.input_schema)
                ),
                max_retries=0,
                args_validator=_ANY,
            )
        return out

    async def get_instructions(self, ctx: Any) -> str | None:
        session = await self._step_session(ctx)
        return session.prompt().system or None

    async def call_tool(self, name: str, tool_args: dict[str, Any], ctx: Any, tool: Any) -> Any:
        # The session as of the messages before the one that made this call, so a load_skill among them applies live.
        messages = list(ctx.messages)
        cut = len(messages)
        for i in range(len(messages) - 1, -1, -1):
            m = messages[i]
            if isinstance(m, ModelResponse) and any(
                isinstance(p, ToolCallPart) and p.tool_call_id == ctx.tool_call_id for p in m.parts
            ):
                cut = i
                break
        session = self._session(ctx, messages[:cut])
        r = await session.dispatch(name, tool_args, call_id=ctx.tool_call_id)
        return r.value if r.ok and r.value is not None and name in self.registry.tools else r.content


def with_skills(
    registry: SkillRegistry,
    *,
    state_from: Callable[[Any], SessionState | Mapping[str, Any] | None] | None = None,
) -> SkillsToolset:
    """A Pydantic AI toolset for a registry. It yields ``load_skill`` plus the tools bound by the skills the
    conversation has loaded, rebuilt from ``ctx.messages`` on every step. Safe to create once and share."""
    return SkillsToolset(registry, state_from=state_from)
