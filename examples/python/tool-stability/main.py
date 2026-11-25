"""Stable tool names, tool order and catalog: what keeps a provider's prompt cache warm as skills load, and how the
catalog behaves as it grows. No model, no API key."""

import asyncio
import re
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402


def names(tools: list[dict[str, Any]]) -> list[str]:
    return [f"{t['name']} (deferred)" if t.get("defer_loading") else t["name"] for t in tools]


async def main() -> None:
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])

    # region bound
    # expose "bound": only bound tools are sent, appended in load order, so earlier tools never move.
    bound = skills.configure(expose="bound").session()
    await bound.call("load_skill", name="docs")
    await bound.call("load_skill", name="refunds")
    print(bound.prompt().tool_names)  # ['load_skill', 'search_docs', 'lookup_order', 'issue_refund']
    # endregion
    assert bound.prompt().tool_names == ["load_skill", "search_docs", "lookup_order", "issue_refund"]

    # region deferred
    # expose "deferred" (the Anthropic default): every bindable tool is declared up front with defer_loading, and
    # load_skill's result surfaces the loaded ones, so the tools array is byte-identical before and after a load.
    deferred = skills.session()
    before = deferred.prompt().render("anthropic")
    await deferred.call("load_skill", name="refunds")
    after = deferred.prompt().render("anthropic")
    print(names(after["tools"]))  # ['load_skill', 'issue_refund (deferred)', 'lookup_order (deferred)', 'search_docs (deferred)']
    # endregion
    assert after["tools"] == before["tools"]
    assert names(after["tools"]) == [
        "load_skill",
        "issue_refund (deferred)",
        "lookup_order (deferred)",
        "search_docs (deferred)",
    ]

    # region invalidations
    # Count prefix breaks over a scripted conversation, per provider, the way a unit test would.
    run = await script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Done.")).run(skills.session())
    print(run.cache_invalidations_for("anthropic"))  # 0 under deferred
    print(skills.configure(expose="bound").session().prompt().shares_prefix_with(skills.session().prompt()))  # True: the system prompt does not depend on expose
    # endregion
    assert run.cache_invalidations_for("anthropic") == 0

    # region catalog
    # The catalog lists loadable skills sorted by name, so its bytes depend only on the registry. Above catalog_limit
    # it switches to search mode: a search_skills tool replaces the enum.
    catalog = next(s for s in skills.session().prompt().sections if s.id == "catalog")
    print((catalog.text or "").split("\n")[1])  # <skill name="accounts">Sign-in problems, ...</skill>
    searching = skills.configure(catalog_limit=4).session()
    print(searching.prompt().tool_names)  # ['load_skill', 'search_skills']
    found = await searching.call("search_skills", query="refund damaged order")
    print(found.content.split("\n")[0])
    # endregion
    assert re.match(r'^<skill name="accounts">', (catalog.text or "").split("\n")[1])
    assert searching.prompt().tool_names == ["load_skill", "search_skills"]
    assert "refunds" in found.content


asyncio.run(main())
