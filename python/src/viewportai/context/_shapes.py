"""Typed views of provider JSON. ``isinstance`` narrows ``object`` to ``dict[Unknown, Unknown]``; these helpers cast
once, at the boundary, so the rest of the code sees ``dict[str, Any]`` and ``list[object]``."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any, cast

__all__ = ["as_list", "as_map"]


def as_map(v: object) -> Mapping[str, Any] | None:
    """``v`` as a string-keyed mapping, or ``None`` when it is not a mapping."""
    return cast("Mapping[str, Any]", v) if isinstance(v, Mapping) else None


def as_list(v: object) -> list[object] | None:
    """``v`` as a list, or ``None`` when it is not a list."""
    return cast("list[object]", v) if isinstance(v, list) else None
