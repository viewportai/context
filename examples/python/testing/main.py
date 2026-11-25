"""Testing an agent's context the way you test the rest of your code: a scripted model, deterministic counters, and
assertions on loads, refusals, budgets and cache behaviour. With pytest, `tmp_skills` and `skill_events` fixtures are
provided by the plugin; this file uses plain asserts so it runs anywhere."""

import asyncio

from viewportai.context.testing import call, fake_skills, fake_tool, load, say, script, word_counter


async def main() -> None:
    # region test
    skills = fake_skills(
        {
            "refunds": {"description": "Refund orders.", "tools": ["issue_refund"], "body": "Refund only looked-up orders."},
            "docs": {"description": "Search help.", "tools": ["search_docs"], "body": "Cite the article."},
        },
        tools=[fake_tool("issue_refund"), fake_tool("search_docs")],
        counter=word_counter(),
        budget=200,
    )

    run = await script(load("refunds"), call("issue_refund", order_id="A-1001"), say("Done.")).run(
        skills.session(), "Refund A-1001"
    )

    assert run.session.loaded_names == ["refunds"]  # the model loaded exactly one skill
    assert run.results[1].ok is True  # and its tool ran
    assert (await run.session.call("search_docs", query="x")).refused is True  # docs was never loaded
    assert run.session.prompt().budget.ok is True  # every request fit
    assert run.cache_invalidations_for("anthropic") == 0  # loading never broke the cached prefix
    assert run.session.prompt("hi").shares_prefix_with(run.session.prompt("bye"))  # the input is not in the prefix
    # endregion

    print(run.session.prompt().explain())


asyncio.run(main())
