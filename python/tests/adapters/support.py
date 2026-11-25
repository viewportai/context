"""The support registry the adapter tests share (the twin of ts/test/adapters/fixtures.ts)."""

from __future__ import annotations

from typing import Any

from viewportai.core import Tool

from viewportai.context import Skill, SkillRegistry

RAN: list[str] = []


def _tool(name: str, result: Any) -> Tool[Any]:
    async def run(args: dict[str, Any]) -> Any:
        RAN.append(name)
        return result(args) if callable(result) else result

    return Tool(
        name=name,
        description=f"{name}.",
        input_schema={
            "type": "object",
            "properties": {
                "order_id": {"type": "string"},
                "query": {"type": "string"},
                "text": {"type": "string"},
                "amount": {"type": "number"},
            },
        },
        execute=run,
    )


REFUND_TOOLS = ["load_skill", "lookup_order", "issue_refund"]


def _lookup(args: dict[str, Any]) -> dict[str, Any]:
    return {"order_id": args.get("order_id"), "status": "delivered", "total": 42.5}


def events_of(t: Any, kind: str) -> list[Any]:
    """The events of one type from a core ``trace()`` (typed loosely: core's union has an open ``UnknownEvent``)."""
    return [e for e in t.events if e.type == kind]


def support(**options: Any) -> SkillRegistry:
    skills = [
        Skill("refunds", "Issue refunds.", "Look up, then refund.", tools=["lookup_order", "issue_refund"]),
        Skill("docs", "Search help.", "Cite articles.", tools=["search_docs", "draft_reply"]),
    ]
    tools = [
        _tool("lookup_order", _lookup),
        _tool("issue_refund", {"refund_id": "R-1"}),
        _tool("search_docs", ["article"]),
        _tool("draft_reply", {"draft": "hi"}),
    ]
    return SkillRegistry(skills, tools=tools, **options)


def spy_tool(name: str) -> Tool[Any]:
    """A fresh tool that records its own runs in ``RAN``, so a "never ran" assertion is not vacuous."""
    return _tool(name, {"ran": name})
