"""The quickstart: the region below is a complete program (the README and the docs page show it as is), and every value
its comments show is what it prints. The checks after it run the same steps on a fresh session and assert those values.
No model, no API key: session.call is exactly the path an adapter takes when the model calls a tool."""

# region quickstart
import asyncio

from tools import issue_refund, lookup_order, search_docs  # core Tool values, in tools.py next to this file
from viewportai import context


async def main() -> None:
    skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
    session = skills.session()

    print(session.prompt("My order A-1001 arrived damaged.").tool_names)  # ['load_skill']   8 skills in the catalog
    print(session.prompt().budget)  # 450 / 8,000 tokens (ok)

    await session.call("load_skill", name="refunds")  # exactly what the model does
    early = await session.call("lookup_order", order_id="A-1001")  # same step as the load
    print(early.content)  # lookup_order is not available yet: the refunds skill was loaded in this same step. ...
    print(session.prompt().tool_names)  # ['load_skill', 'lookup_order', 'issue_refund']   the next step starts here
    order = await session.call("lookup_order", order_id="A-1001")
    print(order.content)  # {"order_id":"A-1001","status":"delivered","total":42.5}
    refused = await session.call("search_docs", query="damage")
    print(refused.content)  # search_docs is not available. Load the docs skill first.
    print(session.prompt().explain())


asyncio.run(main())
# endregion


async def check() -> None:
    """The same steps on a fresh session, asserting every value the comments above show."""
    skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
    session = skills.session()
    assert session.prompt("My order A-1001 arrived damaged.").tool_names == ["load_skill"]
    assert len(session.loadable) == 8
    assert str(session.prompt().budget) == "450 / 8,000 tokens (ok)", str(session.prompt().budget)
    await session.call("load_skill", name="refunds")
    early = await session.call("lookup_order", order_id="A-1001")
    assert early.refused is True
    assert early.content == (
        "lookup_order is not available yet: the refunds skill was loaded in this same step. Read its instructions, "
        "then call lookup_order in your next step."
    )
    assert session.prompt().tool_names == ["load_skill", "lookup_order", "issue_refund"]
    order = await session.call("lookup_order", order_id="A-1001")
    assert order.refused is False
    assert order.content == '{"order_id":"A-1001","status":"delivered","total":42.5}', order.content
    refused = await session.call("search_docs", query="damage")
    assert refused.refused is True
    assert refused.content == "search_docs is not available. Load the docs skill first."


asyncio.run(check())
