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
    counter,
    estimate,
    memoized,
    register_counter,
    resolve_counter,
    tool_text,
)
from .estimate import estimate_tokens
from .providers import anthropic, gemini, gemini_local, openai, remote, tiktoken

__all__ = [
    "TOOL_OVERHEAD",
    "CounterClients",
    "CounterFactory",
    "TokenCounter",
    "ToolSchema",
    "anthropic",
    "count_tool",
    "counter",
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
