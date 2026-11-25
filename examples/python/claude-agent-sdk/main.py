"""Claude Agent SDK: in-process MCP servers, one per skill, enabled as skills load. A real run needs Claude Code and
a key, so this example calls the same server handlers the SDK would, with a stand-in for the live client."""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402

from viewportai.context.claude_agent_sdk import with_skills  # noqa: E402


async def main() -> None:
    # region agent
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])
    ctx = with_skills(skills)  # one per conversation
    # With a key: async with ClaudeSDKClient(ClaudeAgentOptions(**ctx.options)) as client: ctx.attach(client)
    toggles: list[str] = []

    class Client:
        async def toggle_mcp_server(self, name: str, enabled: bool) -> None:
            toggles.append(f"{name}={enabled}")

    ctx.attach(Client())
    # endregion

    load_skill = next(t for t in ctx.tools["skills"] if t.name == "load_skill")
    await load_skill.handler({"name": "refunds"})
    await ctx.settled()

    print(toggles)
    assert "skill-refunds=False" in toggles and toggles[-1] == "skill-refunds=True"
    assert ctx.session.loaded_names == ["support-voice", "refunds"]


asyncio.run(main())
