"""The Anthropic Messages API renderer."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from .shared import conversation, deferred_layout, json_tool, provider_options, system_tiers

if TYPE_CHECKING:
    from viewportai.core import Tool

    from ..prompt import Prompt
    from ..session import ToolResult

__all__ = ["anthropic_expose", "anthropic_tool_result", "render_anthropic"]

Expose = Literal["auto", "bound", "deferred", "allowed"]


def anthropic_expose(p: Prompt, override: Expose | None = None) -> Literal["bound", "deferred"]:
    """Resolve the effective exposure for Anthropic: ``bound`` or ``deferred``."""
    e = override or p.expose
    return "bound" if e in ("bound", "allowed") else "deferred"


def render_anthropic(
    p: Prompt,
    *,
    cache_ttl: Literal["5m", "1h"] | None = None,
    expose: Expose | None = None,
    cache: bool = True,
) -> dict[str, Any]:
    """Messages API request fields: ``system`` blocks with cache markers on the static and session tiers (two of the
    four allowed, never on a tool, so never on a deferred tool), ``tools`` (with ``defer_loading`` under
    ``expose="deferred"``, the default here), and ``messages`` when the prompt has messages or input.

    ``cache_ttl="1h"`` applies to the static marker only (longer TTLs must come first).

    ::

        client.messages.create(model=model, max_tokens=1024, **p.render("anthropic"))
    """
    system: list[dict[str, Any]] = []
    for tier, text in system_tiers(p):
        block: dict[str, Any] = {"type": "text", "text": text}
        if cache and tier != "turn":
            block["cache_control"] = (
                {"type": "ephemeral", "ttl": "1h"} if tier == "static" and cache_ttl == "1h" else {"type": "ephemeral"}
            )
        system.append(block)

    def to_tool(t: Tool[Any], deferred: bool) -> dict[str, Any]:
        j = json_tool(t)
        out: dict[str, Any] = {
            "name": j["name"],
            "description": j["description"],
            "input_schema": j["input_schema"],
            **provider_options(j, "anthropic"),
        }
        if deferred:
            out["defer_loading"] = True
        return out

    messages = conversation(p, lambda content: {"role": "user", "content": content})
    if anthropic_expose(p, expose) == "bound":
        tools = [to_tool(t, False) for t in p.tools]
    else:
        eager, deferred = deferred_layout(p)
        tools = [*(to_tool(t, False) for t in eager), *(to_tool(t, True) for t in deferred)]
    out: dict[str, Any] = {"system": system, "tools": tools}
    if messages is not None:
        out["messages"] = messages
    return out


def anthropic_tool_result(
    result: ToolResult, tool_use_id: str, *, expose: Literal["bound", "deferred"] = "deferred"
) -> dict[str, Any]:
    """A ``tool_result`` block for a ``session.call`` result. Under ``deferred`` (the default), a successful
    ``load_skill`` result also carries ``tool_reference`` blocks for the newly bound tools, so they become callable
    without changing the tools array.

    ::

        block = anthropic_tool_result(await session.dispatch(use.name, use.input, call_id=use.id), use.id)
    """
    content: list[dict[str, Any]] = [{"type": "text", "text": result.content}]
    if expose == "deferred" and result.load is not None and result.load.status == "loaded":
        content.extend({"type": "tool_reference", "tool_name": t} for t in result.load.tools)
    block: dict[str, Any] = {"type": "tool_result", "tool_use_id": tool_use_id, "content": content}
    if not result.ok:
        block["is_error"] = True
    return block
