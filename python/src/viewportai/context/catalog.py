"""The skill catalog the model sees: one line per skill, deterministic, sorted by name."""

from __future__ import annotations

from typing import TYPE_CHECKING, Literal

from .text import first_sentence

if TYPE_CHECKING:
    from collections.abc import Iterable, Mapping

    from .skill import Skill

__all__ = ["CatalogLevel", "catalog_entry", "catalog_usage", "render_catalog", "search_usage"]

CatalogLevel = Literal["full", "sentence", "name"]
"""How much of a catalog entry is shown. Entries degrade under budget pressure: full, then sentence, then name."""


def catalog_entry(s: Skill, level: CatalogLevel = "full") -> str:
    """One catalog line.

    ::

        catalog_entry(refunds)          # <skill name="refunds">Issue refunds for damaged orders. Use when ...</skill>
        catalog_entry(refunds, "name")  # <skill name="refunds"/>
    """
    if level == "name":
        return f'<skill name="{s.name}"/>'
    d = first_sentence(s.description) if level == "sentence" else s.description
    return f'<skill name="{s.name}">{_escape_text(d)}</skill>'


def _escape_text(text: str) -> str:
    """Escape ``&``, ``<`` and ``>`` so a description cannot close or open tags in the system prompt."""
    return text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def render_catalog(skills: Iterable[Skill], levels: Mapping[str, CatalogLevel] | None = None) -> str:
    """The catalog block, sorted by name (code point order; names are ASCII). Same skills and levels, same bytes.

    ::

        render_catalog([billing, refunds])  # "<available_skills>\\n<skill name=...>...</skill>\\n..."
    """
    lines = [catalog_entry(s, (levels or {}).get(s.name, "full")) for s in sorted(skills, key=lambda s: s.name)]
    return "<available_skills>\n" + "\n".join(lines) + "\n</available_skills>"


def catalog_usage(tool_name: str) -> str:
    """The sentence after the catalog that tells the model how to use it."""
    return (
        f"When a task matches a skill, call {tool_name} with its name before acting. "
        "Its instructions and tools arrive in the result."
    )


def search_usage(count: int, tool_name: str) -> str:
    """The catalog section in search mode."""
    return (
        f"{count} skills are available. Call search_skills to find the right one, "
        f"then {tool_name} to load it before acting."
    )
