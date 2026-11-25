"""The provider-neutral renderer."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .shared import conversation, json_tool

if TYPE_CHECKING:
    from ..prompt import Prompt

__all__ = ["render_generic"]


def render_generic(p: Prompt) -> dict[str, Any]:
    """Provider-neutral request: system text, visible tools, deferrable tools, cache hints.

    ::

        request = p.render("generic")
        request["system"], request["tools"]
    """
    messages = conversation(p, lambda content: {"role": "user", "content": content})
    out: dict[str, Any] = {
        "system": p.system,
        "tools": [json_tool(t) for t in p.tools],
        "deferred_tools": [json_tool(t) for t in p.deferred_tools],
        "breakpoints": list(p.breakpoints),
        "prefix": {"static": p.prefix.static, "session": p.prefix.session},
    }
    if messages is not None:
        out["messages"] = messages
    return out
