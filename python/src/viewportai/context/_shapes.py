"""Typed views of provider JSON. ``isinstance`` narrows ``object`` to ``dict[Unknown, Unknown]``; these helpers cast
once, at the boundary, so the rest of the code sees ``dict[str, Any]`` and ``list[object]``."""

from __future__ import annotations

import dataclasses
from collections.abc import Mapping, Sequence
from typing import Any, cast

__all__ = ["as_list", "as_map", "to_plain"]


def as_map(v: object) -> Mapping[str, Any] | None:
    """``v`` as a string-keyed mapping, or ``None`` when it is not a mapping."""
    return cast("Mapping[str, Any]", v) if isinstance(v, Mapping) else None


def as_list(v: object) -> list[object] | None:
    """``v`` as a list, or ``None`` when it is not a list."""
    return cast("list[object]", v) if isinstance(v, list) else None


def to_plain(value: object, _depth: int = 0) -> object:
    """``value`` with every SDK object replaced by plain data, at every level: pydantic models (Anthropic and OpenAI
    SDK blocks, LangChain messages) through ``model_dump(mode="json")``, dataclasses (Pydantic AI parts) through
    ``asdict``, objects with ``to_dict()``, and the dicts and lists holding them. Anything else is returned as it is."""
    if _depth > 64 or value is None or isinstance(value, (str, int, float, bool)):
        return value
    if isinstance(value, Mapping):
        return {k: to_plain(v, _depth + 1) for k, v in cast("Mapping[object, object]", value).items()}
    if isinstance(value, (list, tuple)):
        return [to_plain(v, _depth + 1) for v in cast("Sequence[object]", value)]
    dump = getattr(value, "model_dump", None)
    if callable(dump):
        try:
            return to_plain(dump(mode="json"), _depth + 1)
        except (TypeError, ValueError):
            return to_plain(dump(), _depth + 1)
    if dataclasses.is_dataclass(value) and not isinstance(value, type):
        return to_plain(dataclasses.asdict(value), _depth + 1)
    to_dict = getattr(value, "to_dict", None)
    if callable(to_dict):
        return to_plain(to_dict(), _depth + 1)
    return value
