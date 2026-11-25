"""The built-in keyword router: deterministic, offline BM25 over each skill's name and description."""

from __future__ import annotations

import math
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Final

if TYPE_CHECKING:
    from collections.abc import Sequence

    from ..skill import Skill

__all__ = ["KeywordRouter", "Ranked", "keyword_router", "rank", "terms"]

_STOP: Final = frozenset(
    [
        "a",
        "an",
        "and",
        "are",
        "as",
        "at",
        "be",
        "by",
        "for",
        "from",
        "has",
        "have",
        "i",
        "in",
        "is",
        "it",
        "me",
        "my",
        "of",
        "on",
        "or",
        "our",
        "please",
        "the",
        "this",
        "to",
        "use",
        "want",
        "we",
        "what",
        "when",
        "with",
        "you",
        "your",
    ]
)
# Letters and digits in any script (the twin of JavaScript's /[\p{L}\p{N}]+/u): word characters minus the underscore.
_TERM: Final = re.compile(r"[^\W_]+")
_SUFFIXES: Final = ("ing", "ed", "es", "s")


@dataclass(frozen=True, slots=True)
class Ranked:
    """One ranked skill."""

    name: str
    score: float


def _stem(t: str) -> str:
    # Tiny, deterministic suffix stripping. Identical in TypeScript.
    for suffix in _SUFFIXES:
        if len(t) > len(suffix) + 2 and t.endswith(suffix):
            return t[: -len(suffix)]
    return t


def terms(text: str) -> list[str]:
    """Lowercased, stop-word-free, stemmed terms of ``text``."""
    return [_stem(t) for t in _TERM.findall(text.lower()) if t not in _STOP]


def _round6(x: float) -> float:
    # JavaScript's Math.round rounds halves up; Python's round() rounds them to even.
    return math.floor(x * 1e6 + 0.5) / 1e6


def rank(query: str, skills: Sequence[Skill]) -> list[Ranked]:
    """BM25 (k1 = 1.2, b = 0.75) ranking, ties broken by name."""
    q = list(dict.fromkeys(terms(query)))
    docs = [(s.name, terms(f"{s.name.replace('-', ' ')} {s.description}")) for s in skills]
    n = len(docs)
    if n == 0 or not q:
        return []
    avg = sum(len(d) for _, d in docs) / n
    df: dict[str, int] = {}
    for _, d in docs:
        for t in set(d):
            df[t] = df.get(t, 0) + 1
    k1, b = 1.2, 0.75
    out: list[Ranked] = []
    for name, d in docs:
        score = 0.0
        for t in q:
            f = d.count(t)
            if f == 0:
                continue
            idf = math.log(1 + (n - df.get(t, 0) + 0.5) / (df.get(t, 0) + 0.5))
            score += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * len(d)) / avg))
        score = _round6(score)
        if score > 0:
            out.append(Ranked(name, score))
    return sorted(out, key=lambda r: (-r.score, r.name))


class KeywordRouter:
    """Picks up to ``top_k`` skills whose BM25 score reaches ``min_score``."""

    name = "keyword"

    def __init__(self, top_k: int = 2, min_score: float = 1.0) -> None:
        self.top_k = top_k
        self.min_score = min_score

    def route(self, input: str, candidates: Sequence[Skill]) -> list[str]:
        return [r.name for r in rank(input, candidates) if r.score >= self.min_score][: self.top_k]


def keyword_router(*, top_k: int = 2, min_score: float = 1.0) -> KeywordRouter:
    """Deterministic, offline BM25 over each skill's name and description.

    ::

        skills = skills.configure(router=context.keyword_router(top_k=2))
    """
    return KeywordRouter(top_k, min_score)
