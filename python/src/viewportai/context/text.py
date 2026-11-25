"""Text rules shared by parsing, assembly and truncation. Each is defined on code points and ASCII whitespace only, so
Python produces the same bytes as TypeScript (``str.strip()`` and JavaScript ``trim()`` disagree on Unicode spaces)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Final

from .errors import fmt

if TYPE_CHECKING:
    from collections.abc import Callable

__all__ = ["MARKER_RESERVE", "first_sentence", "normalize_text", "trim_ascii", "trim_end_ascii", "truncate_text"]

_ASCII_WS: Final = " \t\n\r"


def trim_ascii(text: str) -> str:
    """Strip leading and trailing ASCII whitespace (space, tab, LF, CR)."""
    return text.strip(_ASCII_WS)


def trim_end_ascii(text: str) -> str:
    """Strip trailing ASCII whitespace (space, tab, LF, CR)."""
    return text.rstrip(_ASCII_WS)


def normalize_text(text: str) -> str:
    """LF line endings, no trailing spaces or tabs on any line, no leading or trailing blank lines."""
    unified = text.replace("\r\n", "\n").replace("\r", "\n")
    return "\n".join(line.rstrip(" \t") for line in unified.split("\n")).strip("\n")


def first_sentence(text: str) -> str:
    """The first sentence of a description: up to and including the first ``.``, ``!`` or ``?`` that is followed by
    an ASCII whitespace character or ends the text. The whole text when there is none."""
    last = len(text) - 1
    for i, c in enumerate(text):
        if c in ".!?" and (i == last or text[i + 1] in _ASCII_WS):
            return text[: i + 1]
    return text


MARKER_RESERVE: Final = 12
"""Tokens kept free for the ``[truncated N tokens]`` marker."""


def truncate_text(text: str, cap: int, count: Callable[[str], int]) -> str:
    """Cut ``text`` to at most about ``cap`` tokens at a paragraph boundary, ending with ``[truncated N tokens]``.
    Text within the cap is returned unchanged. Defined on code points:

    1. ``keep`` is the largest prefix length (binary search, ``mid = ceil((lo + hi) / 2)``) whose count is at most
       ``cap - MARKER_RESERVE``.
    2. Cut at the start of the last ``\\n\\n`` lying entirely inside that prefix, unless that is before ``keep / 2``.
    3. Strip trailing ASCII whitespace from the kept prefix; N = count(text) - count(kept).
    """
    total = count(text)
    if total <= cap:
        return text
    room = cap - MARKER_RESERVE
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if count(text[:mid]) <= room:
            lo = mid
        else:
            hi = mid - 1
    cut = lo
    for i in range(lo - 2, -1, -1):
        if text[i] == "\n" and text[i + 1] == "\n":
            if i * 2 >= lo:
                cut = i
            break
    kept = trim_end_ascii(text[:cut])
    marker = f"[truncated {fmt(total - count(kept))} tokens]"
    return f"{kept}\n\n{marker}" if kept else marker
