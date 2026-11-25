from __future__ import annotations

from typing import Annotated, Any, TypedDict

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langgraph.graph import END, START, StateGraph, add_messages  # pyright: ignore[reportMissingTypeStubs]  # langgraph.graph ships no py.typed

from viewportai.context.langgraph import skills_delta, skills_reducer, skills_session

from .support import RAN, support


class State(TypedDict):
    messages: Annotated[list[BaseMessage], add_messages]
    skills: Annotated[dict[str, Any], skills_reducer]


def ai(*calls: tuple[str, dict[str, Any]]) -> AIMessage:
    return AIMessage(
        "", tool_calls=[{"id": f"c{i}", "name": n, "args": a, "type": "tool_call"} for i, (n, a) in enumerate(calls)]
    )


async def run_tools(reg: Any, state: dict[str, Any]) -> dict[str, Any]:
    """The tools node of a hand-built graph: calls run on the session as of the messages before the AI message."""
    session = skills_session(reg, {**state, "messages": state["messages"][:-1]})
    before = session.state
    results: list[ToolMessage] = []
    for call in state["messages"][-1].tool_calls:
        r = await session.dispatch(call["name"], call["args"], call_id=call["id"])
        results.append(ToolMessage(r.content, tool_call_id=call["id"], status="success" if r.ok else "error"))
    return {"messages": results, "skills": skills_delta(before, session)}


async def test_assemble_is_pure_and_bound_tools_follow_state() -> None:
    reg = support()
    state: dict[str, Any] = {"messages": [HumanMessage("hi")], "skills": {"v": 1, "loaded": []}}
    first = skills_session(reg, state).prompt()
    again = skills_session(reg, state).prompt()
    assert first.system == again.system
    assert first.tool_names == again.tool_names == ["load_skill"]
    assert first.shares_prefix_with(again)


async def test_load_skill_is_pure_so_a_replayed_tools_node_yields_the_same_delta() -> None:
    reg = support()
    state: dict[str, Any] = {
        "messages": [HumanMessage("hi"), ai(("load_skill", {"name": "refunds"}))],
        "skills": {"v": 1, "loaded": []},
    }
    one = await run_tools(reg, state)
    two = await run_tools(reg, state)
    assert one["skills"] == two["skills"]
    assert [m.content for m in one["messages"]] == [m.content for m in two["messages"]]
    assert [e["name"] for e in one["skills"]["added"]] == ["refunds"]
    merged = skills_reducer(state["skills"], one["skills"])
    assert skills_session(reg, {**state, "skills": merged}).prompt().tool_names == [
        "load_skill",
        "lookup_order",
        "issue_refund",
    ]
    # the reducer is idempotent for an already-applied delta
    assert skills_reducer(merged, one["skills"]) == merged


async def test_an_unbound_call_is_refused_without_running_the_tool() -> None:
    RAN.clear()
    reg = support()
    state: dict[str, Any] = {
        "messages": [HumanMessage("hi"), ai(("issue_refund", {"order_id": "A-1", "amount": 5}))],
        "skills": {"v": 1, "loaded": []},
    }
    out = await run_tools(reg, state)
    refused = out["messages"][0]
    assert refused.content == "issue_refund is not available. Load the refunds skill first."
    assert refused.status == "error"
    assert RAN == []
    assert out["skills"] is None


async def test_a_whole_hand_built_graph_loads_then_calls() -> None:
    reg = support()
    script = [("load_skill", {"name": "refunds"}), ("lookup_order", {"order_id": "A-1001"})]
    offered: list[list[str]] = []

    async def model(state: State) -> dict[str, Any]:
        offered.append(skills_session(reg, state).prompt().tool_names)
        turn = sum(isinstance(m, AIMessage) for m in state["messages"])
        return {"messages": [ai(script[turn]) if turn < len(script) else AIMessage("Done.")]}

    async def tools(state: State) -> dict[str, Any]:
        return await run_tools(reg, dict(state))

    def route(state: State) -> str:
        last = state["messages"][-1]
        return "tools" if isinstance(last, AIMessage) and last.tool_calls else END

    builder: Any = StateGraph(State)  # LangGraph's builder generics are partly unknown to pyright
    builder.add_node("model", model)
    builder.add_node("tools", tools)
    builder.add_edge(START, "model")
    builder.add_conditional_edges("model", route, ["tools", END])
    builder.add_edge("tools", "model")
    graph: Any = builder.compile()
    out = await graph.ainvoke({"messages": [HumanMessage("Refund A-1001")], "skills": {"v": 1, "loaded": []}})
    assert offered[0] == ["load_skill"]
    assert offered[1] == ["load_skill", "lookup_order", "issue_refund"]
    assert out["messages"][-1].content == "Done."
    assert [e["name"] for e in out["skills"]["loaded"]] == ["refunds"]
