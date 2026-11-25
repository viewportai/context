"""The built-in tools (``load_skill``, ``search_skills``, ``read_skill_resource``), the ``LoadResult`` value and the
text a loaded skill turns into."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final
from weakref import WeakKeyDictionary

if TYPE_CHECKING:
    from viewportai.core import Tool

    from .events import LoadStatus
    from .skill import Skill
    from .tokens.counter import ToolSchema

__all__ = [
    "RESOURCE_TOOL",
    "SEARCH_TOOL",
    "LoadResult",
    "load_result_text",
    "load_skill_schema",
    "read_resource_schema",
    "search_skills_schema",
    "skill_block",
    "skill_section",
    "tool_schema",
]

SEARCH_TOOL: Final = "search_skills"
"""Name of the search tool used in search mode (more loadable skills than ``catalog_limit``)."""
RESOURCE_TOOL: Final = "read_skill_resource"
"""Name of the resource tool enabled with ``resources=True``."""


@dataclass(frozen=True, slots=True)
class LoadResult:
    """The outcome of loading a skill (``context/load-result/v1``). Provider neutral; renderers turn it into provider
    blocks. ``tokens`` is exactly what the load added to the budget: each newly loaded skill's content as placed (the
    ``<skill_content>`` block for model loads, the ``<skill>`` section for session-tier loads) plus the schemas of
    tools it newly made visible (zero under ``expose="allowed"``, where every tool is always declared)."""

    status: LoadStatus
    skill: str
    tokens: int = 0
    tools: list[str] = field(default_factory=list[str])
    """Tools this load made visible, in binding order."""
    also_loaded: list[str] = field(default_factory=list[str])
    """Dependencies loaded first, in dependency order."""
    evicted: list[str] = field(default_factory=list[str])
    """Skills unloaded to make room (``on_over_budget="evict"``), in eviction order."""
    message: str | None = None
    """A model-readable explanation when status is not ``loaded``."""

    def to_dict(self) -> dict[str, Any]:
        """The wire shape."""
        return {
            "status": self.status,
            "skill": self.skill,
            "tokens": self.tokens,
            "tools": list(self.tools),
            "also_loaded": list(self.also_loaded),
            "evicted": list(self.evicted),
            "message": self.message,
        }


def tool_schema(tool: Tool[Any]) -> ToolSchema:
    """The serializable part of a tool, as a provider sees it."""
    out: ToolSchema = {"name": tool.name, "input_schema": tool.input_schema}
    if tool.description is not None:
        out["description"] = tool.description
    return out


def load_skill_schema(tool_name: str, names: list[str] | None, catalog: str | None = None) -> ToolSchema:
    """The ``load_skill`` definition. ``names`` is the enum (sorted), or ``None`` in search mode."""
    if catalog:
        where = f"\n\n{catalog}"
    elif names is not None:
        where = " Available skills are listed in <available_skills>."
    else:
        where = f" Use {SEARCH_TOOL} to find skills."
    name_schema: dict[str, Any] = (
        {"type": "string", "enum": list(names)}
        if names is not None
        else {"type": "string", "description": "The skill name."}
    )
    return {
        "name": tool_name,
        "description": f"Load a skill to get its instructions and tools.{where}",
        "input_schema": {
            "type": "object",
            "properties": {"name": name_schema},
            "required": ["name"],
            "additionalProperties": False,
        },
    }


def search_skills_schema(tool_name: str) -> ToolSchema:
    """The ``search_skills`` definition."""
    return {
        "name": SEARCH_TOOL,
        "description": (
            "Search the available skills by keywords. Returns matching skill names and descriptions; "
            f"load one with {tool_name}."
        ),
        "input_schema": {
            "type": "object",
            "properties": {"query": {"type": "string", "description": "What you need to do, in a few words."}},
            "required": ["query"],
            "additionalProperties": False,
        },
    }


def read_resource_schema() -> ToolSchema:
    """The ``read_skill_resource`` definition."""
    return {
        "name": RESOURCE_TOOL,
        "description": "Read a file listed in a loaded skill's <skill_resources>.",
        "input_schema": {
            "type": "object",
            "properties": {
                "skill": {"type": "string", "description": "The loaded skill that lists the file."},
                "path": {"type": "string", "description": "The path exactly as listed."},
            },
            "required": ["skill", "path"],
            "additionalProperties": False,
        },
    }


_BLOCKS: WeakKeyDictionary[Skill, str] = WeakKeyDictionary()
_SECTIONS: WeakKeyDictionary[Skill, str] = WeakKeyDictionary()


def skill_block(s: Skill) -> str:
    """What a model receives for one skill it loads (agentskills.io client guide wrapping). A pure function of the
    skill, so the budget counts exactly this per skill, and replays count the same::

        <skill_content name="refunds">
        ...instructions...

        <skill_resources>
        references/policy.md
        </skill_resources>
        </skill_content>

    The resources part is present only when the skill has resources; with empty instructions the block is the two
    tags (and resources) only.
    """
    text = _BLOCKS.get(s)
    if text is None:
        parts = [s.instructions]
        if s.resources:
            parts.append("<skill_resources>\n" + "\n".join(s.resources) + "\n</skill_resources>")
        inner = "\n\n".join(p for p in parts if p)
        text = f'<skill_content name="{s.name}">\n{inner + chr(10) if inner else ""}</skill_content>'
        _BLOCKS[s] = text
    return text


def skill_section(s: Skill) -> str:
    """The system-prompt section of a skill loaded outside the transcript (always, router, trigger, manual)."""
    text = _SECTIONS.get(s)
    if text is None:
        text = f'<skill name="{s.name}">\n{s.instructions + chr(10) if s.instructions else ""}</skill>'
        _SECTIONS[s] = text
    return text


def load_result_text(result: LoadResult, loaded: list[Skill]) -> str:
    """The full ``load_skill`` result text: each newly loaded skill's block (dependencies first), then status lines.
    Only the blocks are budgeted per skill; the status lines are conversation text like any tool result."""
    if result.status != "loaded":
        return result.message or result.status
    parts = [skill_block(s) for s in loaded]
    if result.tools:
        parts.append(f"Tools now available: {', '.join(result.tools)}.")
    if result.evicted:
        parts.append(f"Unloaded to stay within budget: {', '.join(result.evicted)}.")
    return "\n\n".join(parts)
