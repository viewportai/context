"""Shared tools and registries for the unit tests."""

from __future__ import annotations

from typing import Any

from viewportai.core import Tool, tool

from viewportai.context import Skill, SkillRegistry


@tool
async def lookup_order(order_id: str) -> dict[str, Any]:
    """Look up an order by id."""
    return {"order_id": order_id, "status": "delivered", "total": 42.5}


@tool
async def issue_refund(order_id: str, amount: float) -> dict[str, str]:
    """Refund an order."""
    return {"refund_id": f"R-{order_id[2:]}"}


@tool
async def search_docs(query: str) -> list[str]:
    """Search the help center."""
    return [f"Result for {query}"]


@tool
def draft_reply(text: str) -> dict[str, str]:
    """Draft a reply to the customer (a sync function)."""
    return {"draft": text}


TOOLS = [lookup_order, issue_refund, search_docs, draft_reply]


def support_skills(**options: Any) -> SkillRegistry:
    """A small support registry: orders, refunds (requires orders), docs, a manual admin skill."""
    skills = [
        Skill("voice", "How to talk to customers.", "Be warm and brief.", loading="always"),
        Skill("orders", "Look up orders. Use for order status.", "Look up the order first.", tools=["lookup_order"]),
        Skill(
            "refunds",
            "Issue refunds for damaged orders. Use when a customer asks for money back.",
            "# Refunds\n\nRefunds over $100 need a human.",
            tools=["issue_refund"],
            requires=["orders"],
            priority=70,
        ),
        Skill("docs", "Answer from the help center.", "Search before answering.", tools=["search_docs", "draft_reply"]),
        Skill("admin", "Account administration.", "Staff only.", loading="manual"),
    ]
    return SkillRegistry(skills, tools=TOOLS, **options)


def plain_tool(name: str) -> Tool[Any]:
    async def run(args: dict[str, Any]) -> str:
        return f"{name} ok"

    return Tool(name=name, description=f"{name}.", input_schema={"type": "object"}, execute=run)
