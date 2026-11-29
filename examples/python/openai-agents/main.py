"""OpenAI Agents SDK: a clone of your agent whose tools enable per turn. The run context is the session."""

import asyncio
import sys
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.testing import call, load, say, script  # noqa: E402

from agents import Agent, Runner  # noqa: E402
from viewportai.context.openai_agents import run_options, scripted_model, with_skills  # noqa: E402


async def main() -> None:
    # region agent
    skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])
    model = scripted_model(script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Refunded.")))

    agent = with_skills(skills, Agent(name="support", instructions="You are a support agent.", model=model))
    session = skills.session()  # one per conversation; keep it for the next turn
    result = await Runner.run(
        agent, "My order A-1001 arrived damaged.", context=session, run_config=run_options(session)
    )  # a call to an unloaded tool is a refusal the model reads
    # endregion

    print(model.tool_names)  # what the model could call at each turn
    assert model.tool_names[0] == ["load_skill"]
    assert model.tool_names[1] == ["load_skill", "lookup_order", "issue_refund"]
    assert result.final_output == "Refunded."
    assert session.loaded_names == ["support-voice", "refunds"]


asyncio.run(main())
