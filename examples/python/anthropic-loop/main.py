"""Your own Messages API loop. `FakeClient` stands in for `Anthropic().messages` so this runs with no key."""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402

from anthropic.types import TextBlock, ToolUseBlock  # noqa: E402
from viewportai.context.anthropic import with_skills  # noqa: E402


class FakeClient:
    """Stands in for `AsyncAnthropic().messages`: replays three replies and records each request."""

    def __init__(self) -> None:
        self.requests: list[dict[str, Any]] = []
        # Real SDK block objects, as `response.content` holds them: the loop below appends them inside dict messages.
        self.replies: list[dict[str, Any]] = [
            {"stop_reason": "tool_use", "content": [ToolUseBlock(type="tool_use", id="tu_1", name="load_skill", input={"name": "refunds"})]},
            {"stop_reason": "tool_use", "content": [ToolUseBlock(type="tool_use", id="tu_2", name="lookup_order", input={"order_id": "A-1001"})]},
            {"stop_reason": "end_turn", "content": [TextBlock(type="text", text="Refunded.")]},
        ]

    async def create(self, **request: Any) -> dict[str, Any]:
        self.requests.append(request)
        return self.replies[min(len(self.requests), len(self.replies)) - 1]


async def main() -> None:
    client = FakeClient()

    # region agent
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])
    ctx = with_skills(skills)  # expose "deferred": the tools array and the cached prefix never change

    messages: list[Any] = [{"role": "user", "content": "My order A-1001 arrived damaged."}]
    while True:
        res = await client.create(model="claude-sonnet-5", max_tokens=1024, **await ctx.request(messages))
        messages.append({"role": "assistant", "content": res["content"]})
        if res["stop_reason"] != "tool_use":
            break
        messages.append({"role": "user", "content": await ctx.tool_results(messages)})
    # endregion

    declared = [f"{t['name']}{' (deferred)' if t.get('defer_loading') else ''}" for t in client.requests[0]["tools"]]
    print(declared)
    assert client.requests[2]["tools"] == client.requests[0]["tools"]  # loading a skill did not change the tools array
    assert (await ctx.session(messages)).loaded_names == ["support-voice", "refunds"]


asyncio.run(main())
