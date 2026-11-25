"""Finding tool calls in a message list, in any common provider or framework shape."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, cast

from ._shapes import as_list, as_map, to_plain

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

__all__ = [
    "CallEvent",
    "FoundCall",
    "InputEvent",
    "TranscriptEvent",
    "answered_call_ids",
    "find_tool_calls",
    "is_model_message",
    "transcript_events",
    "user_text",
]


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
    msg = _normalize(m)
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


def _normalize(m: object) -> Mapping[str, Any] | None:
    """A message as a string-keyed mapping with every SDK object inside it (content blocks, ``tool_calls`` entries,
    parts) turned into plain data: dicts holding Anthropic blocks work the same as dicts of dicts."""
    return as_map(to_plain(m))


def _lc_class(m: Mapping[str, Any]) -> str | None:
    """The class name of a serialized LangChain message (``{"lc": 1, "id": [..., "AIMessage"], "kwargs": ...}``)."""
    ident = as_list(m.get("id"))
    if ident is not None and "lc" in m and ident:
        return _str(ident[-1])
    return None


def _lc_type(m: Mapping[str, Any]) -> str | None:
    """LangChain message instances expose ``type`` (``"ai"``, ``"human"``, ``"tool"``)."""
    return _str(m.get("type"))


def is_model_message(m: object) -> bool:
    """True for a message the model wrote: only those can carry tool calls a session should honor."""
    msg = _normalize(m)
    if msg is None:
        return False
    if msg.get("role") in ("assistant", "ai"):
        return True
    if msg.get("type") == "function_call":  # OpenAI Responses item (the model's output)
        return True
    if msg.get("kind") == "response":  # Pydantic AI ModelResponse
        return True
    cls = _lc_class(msg)
    if cls is not None:
        return cls in ("AIMessage", "AIMessageChunk")
    if _lc_type(msg) in ("ai", "AIMessageChunk"):
        return True
    # A serialized LangChain message without its class id: only AI messages carry tool_calls.
    kwargs = as_map(msg.get("kwargs"))
    return msg.get("role") is None and kwargs is not None and isinstance(kwargs.get("tool_calls"), list)


def user_text(m: object) -> str | None:
    """The text of a user message (any common shape), or ``None``."""
    msg = _normalize(m)
    if msg is None:
        return None
    cls = _lc_class(msg)
    body = (as_map(msg.get("kwargs")) or {}) if cls is not None and as_map(msg.get("kwargs")) is not None else msg
    is_user = (
        msg.get("role") == "user"
        or cls == "HumanMessage"
        or (cls is None and _lc_type(msg) == "human")
        or msg.get("kind") == "request"
    )
    if not is_user:
        return None
    content = msg.get("parts") if msg.get("kind") == "request" else body.get("content")
    if isinstance(content, str):
        return content
    blocks = as_list(content)
    if blocks is None:
        return None
    parts: list[str] = []
    for p in blocks:
        part = as_map(p)
        if part is None:
            continue
        if part.get("type") in ("text", "input_text") and isinstance(part.get("text"), str):
            parts.append(part["text"])
        elif part.get("part_kind") == "user-prompt" and isinstance(part.get("content"), str):
            parts.append(part["content"])
    return "\n".join(parts) if parts else None


def answered_call_ids(messages: Sequence[object]) -> set[str]:
    """Ids of tool calls that have a result in the transcript, in any common shape."""
    ids: set[str] = set()

    def add(v: object) -> None:
        if isinstance(v, str):
            ids.add(v)

    for raw in messages:
        m = _normalize(raw)
        if m is None:
            continue
        cls = _lc_class(m)
        kwargs = as_map(m.get("kwargs"))
        body = kwargs if cls is not None and kwargs is not None else m
        if m.get("type") == "function_call_output":  # OpenAI Responses
            add(m.get("call_id"))
        if m.get("role") == "tool" or cls == "ToolMessage" or _lc_type(m) == "tool":  # Chat, LangChain
            add(body.get("tool_call_id"))
        content = as_list(_first(body.get("content"), m.get("parts")))
        for b in content or []:
            block = as_map(b)
            if block is None:
                continue
            if block.get("type") == "tool_result":
                add(block.get("tool_use_id"))  # Anthropic
            elif block.get("type") == "tool-result":
                add(block.get("toolCallId"))  # AI SDK
            elif block.get("part_kind") in ("tool-return", "retry-prompt"):
                add(block.get("tool_call_id"))  # Pydantic AI
    return ids


@dataclass(frozen=True, slots=True)
class InputEvent:
    """A past user message, for input triggers."""

    text: str


@dataclass(frozen=True, slots=True)
class CallEvent:
    """A model tool call, marked answered when its result is in the transcript."""

    call: FoundCall
    answered: bool


TranscriptEvent = InputEvent | CallEvent


def transcript_events(messages: Sequence[object]) -> list[TranscriptEvent]:
    """A conversation as the events a session replays: user inputs (for triggers) and the model's tool calls, each
    marked answered when its result is in the transcript. Tool calls in messages the model did not write are
    ignored."""
    answered = answered_call_ids(messages)
    out: list[TranscriptEvent] = []
    for m in messages:
        text = user_text(m)
        if text is not None:
            out.append(InputEvent(text))
        if not is_model_message(m):
            continue
        for call in _calls_in(m):
            out.append(CallEvent(call, call.id is not None and call.id in answered))
    return out
