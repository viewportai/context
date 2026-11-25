"""A hand-built LangGraph StateGraph with Viewport Context, run as a real DBOS workflow: the model call is a DBOS
step, and Context's own work (assembling the request, applying load_skill) is pure, so it is safe to run again on
replay. DBOS uses a SQLite system database in a temp directory that is deleted at the end: no Postgres, no network,
no keys. Starting the same workflow id again returns the recorded outcome without calling the model again."""

import asyncio
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Annotated, Any, TypedDict

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "quickstart"))

from dbos import DBOS, DBOSConfig, SetWorkflowID  # noqa: E402
from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage  # noqa: E402
from langgraph.graph import END, START, StateGraph  # noqa: E402
from langgraph.graph.message import add_messages  # noqa: E402
from tools import issue_refund, lookup_order, search_docs  # noqa: E402
from viewportai import context  # noqa: E402
from viewportai.context.langgraph import skills_delta, skills_reducer, skills_session  # noqa: E402

# Stand-in for a chat model: replays a scripted conversation and records which tools it was offered.
offered: list[list[str]] = []
script = [
    {"name": "load_skill", "args": {"name": "refunds"}},
    {"name": "lookup_order", "args": {"order_id": "A-1001"}},
]


@DBOS.step()
async def model_step(system: str, tools: list[str], turn: int) -> dict[str, Any]:
    """The model call, recorded by DBOS: on replay the recorded result is returned and this body does not run."""
    offered.append(list(tools))
    assert "<available_skills>" in system
    if turn < len(script):
        return {"content": "", "tool_calls": [{"id": f"call_{turn + 1}", **script[turn]}]}
    return {"content": "Refund on its way.", "tool_calls": []}


class State(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]
    skills: Annotated[dict[str, Any], skills_reducer]


# region graph
skills = context.load_skills("../quickstart/skills", tools=[lookup_order, issue_refund, search_docs])


async def model_node(state: State) -> dict[str, Any]:
    # Assemble and call the model. Assembly is pure: same state, same request, on every replay.
    prompt = skills_session(skills, state).prompt()
    turn = sum(1 for m in state["messages"] if isinstance(m, AIMessage))  # deterministic step input from graph state
    reply = await model_step(prompt.system, prompt.tool_names, turn)
    return {"messages": [AIMessage(reply["content"], tool_calls=[{**c, "type": "tool_call"} for c in reply["tool_calls"]])]}


async def tools_node(state: State) -> dict[str, Any]:
    # Run the model's tool calls through the session: load_skill only changes state (no I/O), and unbound tools are
    # refused without running. Wrap your side-effecting tools' execute in a DBOS step of their own.
    session = skills_session(skills, {**state, "messages": state["messages"][:-1]})
    before = session.state
    last = state["messages"][-1]
    assert isinstance(last, AIMessage)
    results: list[ToolMessage] = []
    for call in last.tool_calls:
        r = await session.dispatch(call["name"], call["args"], call_id=call["id"])
        results.append(ToolMessage(r.content, tool_call_id=call["id"] or "", status="success" if r.ok else "error"))
    return {"messages": results, "skills": skills_delta(before, session)}


def route(state: State) -> str:
    last = state["messages"][-1]
    return "tools" if isinstance(last, AIMessage) and last.tool_calls else END


graph = (
    StateGraph(State)
    .add_node("model", model_node)
    .add_node("tools", tools_node)
    .add_edge(START, "model")
    .add_conditional_edges("model", route, ["tools", END])
    .add_edge("tools", "model")
    .compile()
)
# endregion


@DBOS.workflow()
async def support_workflow(text: str) -> dict[str, Any]:
    out = await graph.ainvoke({"messages": [HumanMessage(text)], "skills": {"v": 1, "loaded": []}})
    return {"messages": [str(m.content) for m in out["messages"]], "skills": out["skills"]}


async def main() -> None:
    scratch = Path(tempfile.mkdtemp(prefix="viewport-dbos-"))
    config: DBOSConfig = {
        "name": "viewport-context-example",
        "system_database_url": f"sqlite:///{scratch / 'dbos.sqlite'}",
        "enable_otlp": False,
        "run_migrations": True,
    }
    DBOS(config=config)
    DBOS.launch()
    try:
        with SetWorkflowID("customer-42"):
            out = await support_workflow("My order A-1001 arrived damaged.")
        print(offered)  # what the model could call at each step
        assert offered[0] == ["load_skill"]
        assert offered[1] == ["load_skill", "lookup_order", "issue_refund"]
        assert out["messages"][-1] == "Refund on its way."
        assert [e["name"] for e in out["skills"]["loaded"]] == ["refunds"]

        # Replay: start the same workflow id again. DBOS returns the recorded outcome and does not run the steps
        # again, so the model is not called and Context's state is identical.
        calls_before = len(offered)
        with SetWorkflowID("customer-42"):
            replay = await support_workflow("My order A-1001 arrived damaged.")
        assert len(offered) == calls_before
        assert replay == out
    finally:
        DBOS.destroy()
        shutil.rmtree(scratch, ignore_errors=True)


asyncio.run(main())
