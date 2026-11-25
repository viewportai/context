"""Routers pick skills for an input before the first model call."""

from __future__ import annotations

from .keyword import KeywordRouter, Ranked, keyword_router, rank, terms
from .router import Router, RouterFactory, register_router, resolve_router, router

__all__ = [
    "KeywordRouter",
    "Ranked",
    "Router",
    "RouterFactory",
    "keyword_router",
    "rank",
    "register_router",
    "resolve_router",
    "router",
    "terms",
]
