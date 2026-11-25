"""Viewport Context: progressive skill loading, per-skill tool binding, context budgets and cache-friendly prompt
assembly for any agent stack.

::

    from viewportai import context

    skills = context.load_skills("skills/", tools=[lookup_order, issue_refund], budget=8_000)
    session = skills.session()
    session.prompt("My order arrived damaged.").tool_names  # ["load_skill"]
    await session.call("load_skill", name="refunds")
"""

from __future__ import annotations

from viewportai.core import Tool, ToolContext, ToolMiddleware

from . import tokens as counters
from .catalog import CatalogLevel, catalog_entry, render_catalog
from .config import (
    CONFIG_FILE,
    ContextBudget,
    Expose,
    LoadedConfig,
    ResolvedOptions,
    SessionOptions,
    env_config,
    load_config,
)
from .errors import ContextBudgetExceeded, ContextError, SkillNotFound, ToolNotLoaded
from .events import ContextEvent, ContextEventListener, LoadStatus, Via
from .export import ExportResult, Omitted, export_skills
from .lint import RECOMMENDED_MAX_LINES, RECOMMENDED_MAX_TOKENS, LintIssue
from .prompt import (
    BudgetReport,
    Dropped,
    ExtraSection,
    Prompt,
    PromptPrefix,
    Provider,
    Renderer,
    Section,
    SectionBudget,
    Tier,
    register_renderer,
)
from .registry import LoadOptions, RegistryOptions, SkillRegistry, SkillTokens, aload_skills, load_skills
from .render.anthropic import anthropic_expose, anthropic_tool_result, render_anthropic
from .render.gemini import render_gemini
from .render.generic import render_generic
from .render.openai import openai_expose, render_openai
from .render.shared import json_tool
from .routers import KeywordRouter, Router, RouterFactory, keyword_router, register_router, router
from .session import (
    RESOURCE_CAP,
    LoadedEntry,
    LoadedSkill,
    Placement,
    Session,
    SessionState,
    SessionStateEntry,
    ToolResult,
    is_resource_path,
)
from .skill import (
    ALWAYS_PRIORITY,
    DEFAULT_PRIORITY,
    Loading,
    ParseResult,
    Skill,
    Trigger,
    define_skill,
    parse_skill,
)
from .source import DirSource, RawSkill, SkillSource, from_dir, inline
from .text import first_sentence, normalize_text, truncate_text
from .tokens import (
    TOOL_OVERHEAD,
    CounterClients,
    CounterFactory,
    TokenCounter,
    ToolSchema,
    count_tool,
    estimate_tokens,
    register_counter,
    resolve_counter,
    tool_text,
)
from .tokens.counter import counter
from .tools import RESOURCE_TOOL, SEARCH_TOOL, LoadResult, skill_block, skill_section, tool_schema

__version__ = "0.1.0"

__all__ = [
    "ALWAYS_PRIORITY",
    "CONFIG_FILE",
    "DEFAULT_PRIORITY",
    "RECOMMENDED_MAX_LINES",
    "RECOMMENDED_MAX_TOKENS",
    "RESOURCE_CAP",
    "RESOURCE_TOOL",
    "SEARCH_TOOL",
    "TOOL_OVERHEAD",
    "BudgetReport",
    "CatalogLevel",
    "ContextBudget",
    "ContextBudgetExceeded",
    "ContextError",
    "ContextEvent",
    "ContextEventListener",
    "CounterClients",
    "CounterFactory",
    "DirSource",
    "Dropped",
    "ExportResult",
    "Expose",
    "ExtraSection",
    "KeywordRouter",
    "LintIssue",
    "LoadOptions",
    "LoadResult",
    "LoadStatus",
    "LoadedConfig",
    "LoadedEntry",
    "LoadedSkill",
    "Loading",
    "Omitted",
    "ParseResult",
    "Placement",
    "Prompt",
    "PromptPrefix",
    "Provider",
    "RawSkill",
    "RegistryOptions",
    "Renderer",
    "ResolvedOptions",
    "Router",
    "RouterFactory",
    "Section",
    "SectionBudget",
    "Session",
    "SessionOptions",
    "SessionState",
    "SessionStateEntry",
    "Skill",
    "SkillNotFound",
    "SkillRegistry",
    "SkillSource",
    "SkillTokens",
    "Tier",
    "TokenCounter",
    "Tool",
    "ToolContext",
    "ToolMiddleware",
    "ToolNotLoaded",
    "ToolResult",
    "ToolSchema",
    "Trigger",
    "Via",
    "aload_skills",
    "anthropic_expose",
    "anthropic_tool_result",
    "catalog_entry",
    "count_tool",
    "counter",
    "counters",
    "define_skill",
    "env_config",
    "estimate_tokens",
    "export_skills",
    "first_sentence",
    "from_dir",
    "inline",
    "is_resource_path",
    "json_tool",
    "keyword_router",
    "load_config",
    "load_skills",
    "normalize_text",
    "openai_expose",
    "parse_skill",
    "register_counter",
    "register_renderer",
    "register_router",
    "render_anthropic",
    "render_catalog",
    "render_gemini",
    "render_generic",
    "render_openai",
    "resolve_counter",
    "router",
    "skill_block",
    "skill_section",
    "tool_schema",
    "tool_text",
    "truncate_text",
]
