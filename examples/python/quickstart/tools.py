"""The three tools every example shares, as core ``Tool`` values with the same JSON Schemas as the TypeScript
examples. Wire names (``lookup_order``) are what SKILL.md files bind, not the variable names."""

from __future__ import annotations

from typing import Any

from viewportai.core import Tool


async def _lookup_order(args: dict[str, Any]) -> dict[str, Any]:
    return {"order_id": args["order_id"], "status": "delivered", "total": 42.5}


async def _issue_refund(args: dict[str, Any]) -> dict[str, str]:
    return {"refund_id": f"R-{args['order_id']}"}


async def _search_docs(args: dict[str, Any]) -> list[str]:
    return [f"How to report {args['query']}"]


lookup_order = Tool(
    name="lookup_order",
    description="Look up an order by id.",
    input_schema={"type": "object", "properties": {"order_id": {"type": "string"}}, "required": ["order_id"]},
    execute=_lookup_order,
)

issue_refund = Tool(
    name="issue_refund",
    description="Refund an order, in dollars.",
    input_schema={
        "type": "object",
        "properties": {"order_id": {"type": "string"}, "amount": {"type": "number", "minimum": 0}},
        "required": ["order_id", "amount"],
    },
    execute=_issue_refund,
)

search_docs = Tool(
    name="search_docs",
    description="Search the help center.",
    input_schema={"type": "object", "properties": {"query": {"type": "string"}}, "required": ["query"]},
    execute=_search_docs,
)
