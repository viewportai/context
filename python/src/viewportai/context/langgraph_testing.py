"""A scripted LangChain chat model for tests: each call plays the next step of a Context ``script()``."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from langchain_core.language_models.chat_models import BaseChatModel
from langchain_core.messages import AIMessage, BaseMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from pydantic import Field

from ._shapes import as_map

if TYPE_CHECKING:
    from collections.abc import Sequence

    from .testing import Script

__all__ = ["ScriptedChatModel", "scripted_model"]


class ScriptedChatModel(BaseChatModel):
    """A fake chat model that replays fixed replies and records the tools bound for each call."""

    replies: list[AIMessage] = Field(default_factory=list[AIMessage])
    bound_tools: list[list[str]] = Field(default_factory=list[list[str]])
    """Tool names bound for each model call, in call order."""
    calls: list[list[BaseMessage]] = Field(default_factory=list[list[BaseMessage]])
    """The messages sent on each call."""
    cursor: int = 0

    @property
    def _llm_type(self) -> str:
        return "viewport-scripted"

    def bind_tools(self, tools: Sequence[object], **kwargs: Any) -> Any:
        names: list[str] = []
        for t in tools:
            mapping = as_map(t)
            names.append(str(mapping.get("name", "")) if mapping is not None else str(getattr(t, "name", "")))
        self.bound_tools.append(names)
        return self

    def _generate(
        self, messages: list[BaseMessage], stop: Any = None, run_manager: Any = None, **kwargs: Any
    ) -> ChatResult:
        self.calls.append(list(messages))
        reply = self.replies[min(self.cursor, len(self.replies) - 1)]
        self.cursor += 1
        return ChatResult(generations=[ChatGeneration(message=reply)])


def scripted_model(s: Script, *, tool_name: str = "load_skill") -> ScriptedChatModel:
    """Each call plays the next step of ``script(...)`` as tool calls or a final message. No network, no key.

    ::

        model = scripted_model(script(load("refunds"), call("issue_refund", order_id="A-1001"), say("Done")))
        agent = create_agent(model, tools=[], middleware=[with_skills(skills)])
    """
    replies: list[AIMessage] = []
    for i, step in enumerate(s.steps, start=1):
        if step.kind == "say":
            replies.append(AIMessage(step.text))
        else:
            name, args = (tool_name, {"name": step.skill}) if step.kind == "load" else (step.tool, step.args)
            replies.append(
                AIMessage("", tool_calls=[{"name": name, "args": args, "id": f"call_{i}", "type": "tool_call"}])
            )
    return ScriptedChatModel(replies=replies)
