"""The README quickstart (`make docs` checks the README against the region below), then assertions that every value
its comments claim is what the code returns. No model, no API key: session.call is exactly the path an adapter
takes when the model calls a tool."""

import asyncio


async def main() -> None:
    # region quickstart
    from viewportai import context
    from tools import issue_refund, lookup_order, search_docs  # core @tool functions

    skills = context.load_skills("skills", tools=[lookup_order, issue_refund, search_docs], budget=8_000)
    session = skills.session()

    session.prompt("My order A-1001 arrived damaged.").tool_names  # ['load_skill']   8 skills in the catalog
    session.prompt().budget  # 450 / 8,000 tokens (ok)

    await session.call("load_skill", name="refunds")  # exactly what the model does
    session.prompt().tool_names  # ['load_skill', 'lookup_order', 'issue_refund']
    await session.call("search_docs", query="damage")  # refused: "search_docs is not available. Load the docs skill first."
    # endregion

    # The same steps on a fresh session, checked.
    check = skills.session()
    assert check.prompt("My order A-1001 arrived damaged.").tool_names == ["load_skill"]
    assert len(check.loadable) == 8
    assert str(check.prompt().budget) == "450 / 8,000 tokens (ok)", str(check.prompt().budget)
    await check.call("load_skill", name="refunds")
    assert check.prompt().tool_names == ["load_skill", "lookup_order", "issue_refund"]
    refused = await check.call("search_docs", query="damage")
    assert refused.refused is True
    assert refused.content == "search_docs is not available. Load the docs skill first."
    assert session.prompt().tool_names == check.prompt().tool_names

    print(session.prompt().explain())


asyncio.run(main())
