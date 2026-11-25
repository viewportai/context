from __future__ import annotations

import json
from typing import Any

import anthropic
import httpx2
import openai
from viewportai.core import trace

from viewportai.context.anthropic import with_skills as anthropic_skills
from viewportai.context.openai import with_skills as openai_skills

from .support import RAN, events_of, support


def cast_any(fn: Any) -> Any:
    """The SDKs' generated overloads are partially unknown to pyright; tests treat the call as untyped."""
    return fn


def anthropic_reply(content: list[dict[str, Any]], stop: str) -> dict[str, Any]:
    return {
        "id": "msg_1", "type": "message", "role": "assistant", "model": "m", "content": content,
        "stop_reason": stop, "stop_sequence": None, "usage": {"input_tokens": 1, "output_tokens": 1},
    }  # fmt: skip


def anthropic_client(steps: list[dict[str, Any]], seen: list[dict[str, Any]]) -> anthropic.AsyncAnthropic:
    queue = list(steps)

    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(json.loads(request.content))
        return httpx2.Response(200, json=queue.pop(0))

    return anthropic.AsyncAnthropic(api_key="x", http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)))


def tool_use(id_: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
    return {"type": "tool_use", "id": id_, "name": name, "input": args}


async def run_anthropic(ctx: Any, steps: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    seen: list[dict[str, Any]] = []
    client = anthropic_client(steps, seen)
    messages: list[Any] = [{"role": "user", "content": "My order A-1001 arrived damaged."}]
    while True:
        res: Any = await cast_any(client.messages.create)(model="m", max_tokens=100, **await ctx.request(messages))
        messages.append({"role": "assistant", "content": [b.model_dump(exclude_none=True) for b in res.content]})
        if res.stop_reason != "tool_use":
            return seen, messages
        messages.append({"role": "user", "content": await ctx.tool_results(messages)})


async def test_anthropic_loop_tools_surface_through_tool_references() -> None:
    ctx = anthropic_skills(support())
    steps = [
        anthropic_reply([tool_use("t1", "load_skill", {"name": "refunds"})], "tool_use"),
        anthropic_reply([tool_use("t2", "lookup_order", {"order_id": "A-1001"})], "tool_use"),
        anthropic_reply([{"type": "text", "text": "Done."}], "end_turn"),
    ]
    with trace() as t:
        seen, messages = await run_anthropic(ctx, steps)
    declared = [[(x["name"], x.get("defer_loading", False)) for x in r["tools"]] for r in seen]
    assert declared[0] == declared[1] == declared[2]  # the tools array never changes as skills load
    assert declared[0][0] == ("load_skill", False)
    assert ("lookup_order", True) in declared[0]
    result = messages[2]["content"][0]
    assert result["content"][-1] == {
        "type": "tool_reference",
        "tool_name": "lookup_order",
    } or "tool_reference" in json.dumps(result)
    assert any(e.skill == "refunds" for e in events_of(t, "skill_load"))
    assert [m for m in seen[0]["system"] if "cache_control" in m]
    session = await ctx.session(messages)
    assert session.loaded_names == ["refunds"]


async def test_anthropic_unbound_call_is_refused_and_never_runs() -> None:
    RAN.clear()
    ctx = anthropic_skills(support())
    steps = [
        anthropic_reply([tool_use("t1", "issue_refund", {"order_id": "A-1", "amount": 5})], "tool_use"),
        anthropic_reply([{"type": "text", "text": "Sorry."}], "end_turn"),
    ]
    _, messages = await run_anthropic(ctx, steps)
    block = messages[2]["content"][0]
    assert block["is_error"] is True
    assert "Load the refunds skill first" in block["content"][0]["text"]
    assert RAN == []
    assert await ctx.tool_results(messages) == []


async def test_anthropic_bound_mode_state_and_extra() -> None:
    reg = support()
    ctx = anthropic_skills(reg, expose="bound", cache=False)
    saved = reg.session()
    saved.load("docs")
    req = await ctx.request([{"role": "user", "content": "hi"}], state=saved.state, extra={"date": "2026-11-25"})
    assert [t["name"] for t in req["tools"]] == ["load_skill", "search_docs", "draft_reply"]
    assert "2026-11-25" in req["system"][-1]["text"]
    assert all("cache_control" not in b for b in req["system"])
    results = await ctx.tool_results(
        [{"role": "assistant", "content": [tool_use("a", "load_skill", {"name": "refunds"})]}], state=saved.state
    )
    assert len(results[0]["content"]) == 1


def openai_client(steps: list[dict[str, Any]], seen: list[dict[str, Any]]) -> openai.AsyncOpenAI:
    queue = list(steps)

    def handle(request: httpx2.Request) -> httpx2.Response:
        seen.append(json.loads(request.content))
        return httpx2.Response(200, json=queue.pop(0))

    return openai.AsyncOpenAI(api_key="x", http_client=httpx2.AsyncClient(transport=httpx2.MockTransport(handle)))


def responses_reply(output: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "id": "resp_1", "object": "response", "created_at": 1, "model": "m", "output": output,
        "parallel_tool_calls": True,
        "tool_choice": "auto", "tools": [], "status": "completed",
    }  # fmt: skip


def call_item(id_: str, name: str, args: dict[str, Any]) -> dict[str, Any]:
    return {
        "type": "function_call",
        "id": f"fc_{id_}",
        "call_id": id_,
        "name": name,
        "arguments": json.dumps(args),
        "status": "completed",
    }


def message_item(text: str) -> dict[str, Any]:
    return {"type": "message", "id": "m1", "role": "assistant", "status": "completed",
            "content": [{"type": "output_text", "text": text, "annotations": []}]}  # fmt: skip


async def test_openai_responses_loop_with_allowed_mode() -> None:
    RAN.clear()
    ctx = openai_skills(support(), expose="allowed")
    seen: list[dict[str, Any]] = []
    client = openai_client(
        [
            responses_reply([call_item("c1", "load_skill", {"name": "refunds"})]),
            responses_reply([call_item("c2", "lookup_order", {"order_id": "A-1001"})]),
            responses_reply([message_item("Done.")]),
        ],
        seen,
    )
    conversation: list[Any] = [{"role": "user", "content": "My order A-1001 arrived damaged."}]
    with trace() as t:
        while True:
            res: Any = await cast_any(client.responses.create)(model="m", **await ctx.request(conversation))
            conversation.extend(i.model_dump(exclude_none=True) for i in res.output)
            results = await ctx.tool_results(conversation)
            if not results:
                break
            conversation.extend(results)
    declared = [[x["name"] for x in r["tools"]] for r in seen]
    assert declared[0] == declared[1] == declared[2]
    assert "issue_refund" in declared[0]
    choice = [[x["name"] for x in r["tool_choice"]["tools"]] for r in seen]
    assert choice[0] == ["load_skill"]
    assert choice[1] == ["load_skill", "lookup_order", "issue_refund"]
    assert RAN == ["lookup_order"]
    assert bool(events_of(t, "skill_load"))
    assert (await ctx.session(conversation)).loaded_names == ["refunds"]


async def test_openai_unbound_call_refused_and_chat_shape() -> None:
    RAN.clear()
    responses = openai_skills(support())
    refused = await responses.tool_results([call_item("c1", "issue_refund", {"order_id": "A", "amount": 1})])
    assert refused[0]["type"] == "function_call_output"
    assert "not available" in refused[0]["output"]
    assert RAN == []
    chat = openai_skills(support(), api="chat")
    messages: list[Any] = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "tool_calls": [
                {"id": "x1", "type": "function", "function": {"name": "load_skill", "arguments": '{"name": "docs"}'}}
            ],
        },
    ]
    out = await chat.tool_results(messages)
    assert out[0]["role"] == "tool"
    assert out[0]["tool_call_id"] == "x1"
    messages.extend(out)
    assert await chat.tool_results(messages) == []
    req = await chat.request(messages)
    assert req["messages"][0]["role"] == "system"
    assert [t["function"]["name"] for t in req["tools"]] == [
        "load_skill",
        "search_docs",
        "draft_reply",
    ]


async def test_a_tool_called_in_the_same_message_as_the_load_that_binds_it_is_refused() -> None:
    RAN.clear()
    ctx = anthropic_skills(support())
    messages: list[Any] = [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": [
                tool_use("a", "load_skill", {"name": "refunds"}),
                tool_use("b", "lookup_order", {"order_id": "A"}),
            ],
        },
    ]
    results = await ctx.tool_results(messages)
    assert results[0]["is_error"] is False if "is_error" in results[0] else True
    assert results[1]["is_error"] is True
    assert "loaded in this same step" in results[1]["content"][0]["text"]
    assert RAN == []
    messages.append({"role": "user", "content": results})
    next_step = await ctx.request(messages)  # the next request opens the next step
    assert "lookup_order" in json.dumps(next_step["tools"])


async def test_anthropic_sdk_block_objects_inside_dict_messages_are_replayed() -> None:
    from anthropic.types import TextBlock, ToolUseBlock

    RAN.clear()
    ctx = anthropic_skills(support())
    # the usual loop: {"role": "assistant", "content": response.content}, where the blocks are SDK objects
    content: list[Any] = [
        TextBlock(type="text", text="Loading."),
        ToolUseBlock(type="tool_use", id="tu_1", name="load_skill", input={"name": "refunds"}),
    ]
    messages: list[Any] = [{"role": "user", "content": "hi"}, {"role": "assistant", "content": content}]
    results = await ctx.tool_results(messages)
    assert len(results) == 1
    assert results[0]["tool_use_id"] == "tu_1"
    assert "<skill_content" in results[0]["content"][0]["text"]
    messages.append({"role": "user", "content": results})
    assert (await ctx.session(messages)).loaded_names == ["refunds"]  # the load survives the rebuild
    messages.append(
        {
            "role": "assistant",
            "content": [ToolUseBlock(type="tool_use", id="tu_2", name="lookup_order", input={"order_id": "A"})],
        }
    )
    second = await ctx.tool_results(messages)
    assert second[0]["tool_use_id"] == "tu_2"
    assert "delivered" in second[0]["content"][0]["text"]
    assert RAN == ["lookup_order"]
    assert await ctx.tool_results([*messages, {"role": "user", "content": second}]) == []


async def test_openai_sdk_objects_inside_dict_messages_are_replayed() -> None:
    from openai.types.responses import ResponseFunctionToolCall

    ctx = openai_skills(support())
    call = ResponseFunctionToolCall(
        type="function_call", call_id="c1", name="load_skill", arguments='{"name": "refunds"}', status="completed"
    )
    conversation: list[Any] = [{"role": "user", "content": "hi"}, call]
    results = await ctx.tool_results(conversation)
    assert results[0]["call_id"] == "c1"
    assert "<skill_content" in results[0]["output"]
    conversation.extend(results)
    assert (await ctx.session(conversation)).loaded_names == ["refunds"]
    assert await ctx.tool_results(conversation) == []
    chat = openai_skills(support(), api="chat")
    from openai.types.chat import ChatCompletionMessageToolCall

    tool_call = ChatCompletionMessageToolCall.model_validate(
        {"id": "x1", "type": "function", "function": {"name": "load_skill", "arguments": '{"name": "docs"}'}}
    )
    wrapped: list[Any] = [{"role": "user", "content": "hi"}, {"role": "assistant", "tool_calls": [tool_call]}]
    out = await chat.tool_results(wrapped)
    assert out[0]["tool_call_id"] == "x1"
    wrapped.extend(out)
    assert (await chat.session(wrapped)).loaded_names == ["docs"]
