"""Finding tool calls in a message list, in any common provider or framework shape."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, cast

from ._shapes import as_list, as_map

if TYPE_CHECKING:
    from collections.abc import Sequence

__all__ = ["FoundCall", "find_tool_calls"]


@dataclass(frozen=True, slots=True)
class FoundCall:
    """A tool call found in a message list."""

    name: str
    id: str | None = None
    args: dict[str, Any] = field(default_factory=dict[str, Any])


def _parse_args(v: object) -> dict[str, Any]:
    direct = as_map(v)
    if direct is not None:
        return dict(direct)
    if isinstance(v, str):
        try:
            parsed: object = json.loads(v)
        except ValueError:
            return {}
        return dict(as_map(parsed) or {})
    return {}


def _str(v: object) -> str | None:
    return v if isinstance(v, str) else None


def _first(*values: object) -> Any:  # noqa: ANN401 - a JSON value of any shape
    """JavaScript's ``a ?? b``: the first value that is not ``None``."""
    for v in values:
        if v is not None:
            return v
    return None


def _calls_in(m: object) -> list[FoundCall]:
    """One message or item to the tool calls it contains."""
    msg = as_map(m)
    if msg is None:
        return []
    out: list[FoundCall] = []
    # OpenAI Responses item: { type: "function_call", name, arguments, call_id }
    if msg.get("type") == "function_call" and isinstance(msg.get("name"), str):
        out.append(
            FoundCall(
                msg["name"],
                cast("str | None", _first(_str(msg.get("call_id")), _str(msg.get("id")))),
                _parse_args(msg.get("arguments")),
            )
        )
        return out
    # OpenAI Chat / LangChain: tool_calls: [{ id, function: { name, arguments } } | { id, name, args }]
    kwargs = as_map(msg.get("kwargs")) or {}
    tool_calls = as_list(_first(msg.get("tool_calls"), kwargs.get("tool_calls")))
    if tool_calls is not None:
        for c in tool_calls:
            call = as_map(c)
            if call is None:
                continue
            fn_map = as_map(call.get("function"))
            name = cast("str | None", _first(_str(fn_map.get("name") if fn_map else None), _str(call.get("name"))))
            if name:
                out.append(
                    FoundCall(
                        name, _str(call.get("id")), _parse_args(fn_map.get("arguments") if fn_map else call.get("args"))
                    )
                )
    # Content blocks: Anthropic { type: "tool_use", id, name, input }, AI SDK { type: "tool-call", toolCallId,
    # toolName, input }, Pydantic AI { part_kind: "tool-call", tool_name, tool_call_id, args }
    content = as_list(_first(msg.get("content"), msg.get("parts")))
    if content is not None:
        for b in content:
            block = as_map(b)
            if block is None:
                continue
            if block.get("type") == "tool_use" and isinstance(block.get("name"), str):
                out.append(FoundCall(block["name"], _str(block.get("id")), _parse_args(block.get("input"))))
            elif block.get("type") == "tool-call" and isinstance(block.get("toolName"), str):
                out.append(
                    FoundCall(
                        block["toolName"],
                        _str(block.get("toolCallId")),
                        _parse_args(_first(block.get("input"), block.get("args"))),
                    )
                )
            elif block.get("part_kind") == "tool-call" and isinstance(block.get("tool_name"), str):
                out.append(
                    FoundCall(block["tool_name"], _str(block.get("tool_call_id")), _parse_args(block.get("args")))
                )
    return out


def find_tool_calls(messages: Sequence[object]) -> list[FoundCall]:
    """Every tool call in a message list, in order."""
    return [call for m in messages for call in _calls_in(m)]
