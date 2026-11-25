"""A support agent's context under a token budget: per-request extras that give way in priority order, and skill
loads that are refused (or evict older loads) when they would not fit. No model, no API key."""

import asyncio
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402


async def main() -> None:
    # region registry
    skills = context.load_skills(
        "../quickstart/skills",
        tools=[lookup_order, issue_refund, search_docs],
        instructions="You are the support agent for Acme Outfitters. Resolve the customer's issue in as few turns as possible.",
        budget=550,  # input tokens Context may use per request
    )
    # endregion

    # region extras
    order_history = [f"Order A-{1000 + i}: delivered, total ${40 + i}." for i in range(12)]
    session = skills.session()
    prompt = session.prompt(
        "My order A-1001 arrived damaged.",
        extra=[
            context.ExtraSection("date", "Today is 2026-11-25.", truncate=False),  # never cut, never dropped
            context.ExtraSection("order_history", "\n\n".join(order_history), priority=20),  # gives way first
            context.ExtraSection("policy", "Damaged items: refund without a return.", priority=60),
        ],
    )

    print(prompt.explain())
    print(prompt.dropped)  # [Dropped(id='order_history', action='truncated', tokens_saved=...)]
    # endregion
    assert prompt.budget.ok is True
    assert [(d.id, d.action) for d in prompt.dropped] == [("order_history", "truncated")]
    assert "Today is 2026-11-25." in prompt.system
    assert "Damaged items: refund without a return." in prompt.system
    assert "[truncated" in prompt.system

    # region evict
    # By default a load that does not fit unloads older model, router and trigger loads, lowest priority first.
    await session.call("load_skill", name="docs")
    loaded = await session.call("load_skill", name="refunds")
    print(loaded.load.evicted if loaded.load else None)  # ['docs']: its tools unbind on the next step
    session.prompt()  # the model's next step
    print(session.prompt().tool_names)  # ['load_skill', 'lookup_order', 'issue_refund']
    # endregion
    assert loaded.load is not None and loaded.load.evicted == ["docs"]
    assert session.prompt().tool_names == ["load_skill", "lookup_order", "issue_refund"]

    # region reject
    # on_over_budget="reject" keeps what is loaded; the model reads why, and what it can do (it cannot unload).
    strict = skills.configure(on_over_budget="reject").session()
    await strict.call("load_skill", name="docs")
    refused = await strict.call("load_skill", name="refunds")
    print(
        refused.content
    )  # Loading refunds needs 220 tokens; only 176 are free. Continue with the skills already loaded.
    # endregion
    assert refused.load is not None and refused.load.status == "over_budget"
    assert re.match(
        r"^Loading refunds needs \d+ tokens; only \d+ are free\. Continue with the skills already loaded\.$",
        refused.content,
    )
    assert strict.prompt().tool_names == ["load_skill", "search_docs"]


asyncio.run(main())
