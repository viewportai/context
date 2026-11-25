"""Built-in token counters (``from viewportai.context import counters``).

::

    skills = load_skills("skills", counter=counters.tiktoken("o200k_base"))
"""

from __future__ import annotations

from .counter import (
    TOOL_OVERHEAD,
    CounterClients,
    CounterFactory,
    TokenCounter,
    ToolSchema,
    count_tool,
    memoized,
    register_counter,
    resolve_counter,
    tool_text,
)
from .counter import estimate as _estimate
from .estimate import estimate_tokens
from .providers import anthropic, gemini, gemini_local, openai, remote, tiktoken


def estimate() -> TokenCounter:
    """The default counter: deterministic, dependency free, pinned by ``spec/conformance/estimate``."""
    return _estimate()


__all__ = [
    "TOOL_OVERHEAD",
    "CounterClients",
    "CounterFactory",
    "TokenCounter",
    "ToolSchema",
    "anthropic",
    "count_tool",
    "estimate",
    "estimate_tokens",
    "gemini",
    "gemini_local",
    "memoized",
    "openai",
    "register_counter",
    "remote",
    "resolve_counter",
    "tiktoken",
    "tool_text",
]
