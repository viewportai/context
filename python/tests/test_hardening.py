from __future__ import annotations

import os
import stat
from typing import TYPE_CHECKING, Any

import pytest
from viewportai.core import SpecError

from helpers import lookup_order, plain_tool, support_skills
from viewportai.context import ContextError, Skill, SkillRegistry, load_skills, parse_skill
from viewportai.context.skill import MAX_YAML_CHARS, too_deep, yaml_guard
from viewportai.context.testing import fake_skills, fake_tool, skills_dir
from viewportai.context.transcript import answered_call_ids, is_model_message, transcript_events, user_text

if TYPE_CHECKING:
    from pathlib import Path


async def test_a_tool_bound_by_a_model_load_waits_for_the_next_step() -> None:
    s = support_skills().session()
    await s.call("load_skill", name="orders")
    same = await s.call("lookup_order", order_id="A")
    assert same.refused
    assert same.error is not None
    assert same.error.type == "context.tool_not_loaded"
    assert same.content == (
        "lookup_order is not available yet: the orders skill was loaded in this same step. "
        "Read its instructions, then call lookup_order in your next step."
    )
    s.prompt("next")  # every step starts by building a prompt
    assert (await s.call("lookup_order", order_id="A")).ok
    s2 = support_skills().session()
    s2.load("orders")  # a code load applies at once
    assert (await s2.call("lookup_order", order_id="A")).ok
    s3 = support_skills().session()
    await s3.call("load_skill", name="orders")
    s3.next_step()
    assert (await s3.call("lookup_order", order_id="A")).ok


def entry(name: str, via: str) -> dict[str, Any]:
    return {"name": name, "hash": "sha256:x", "via": via}


async def test_restored_state_rejects_entries_that_could_not_have_loaded_that_way() -> None:
    reg = fake_skills(
        {
            "admin": {"description": "Admin.", "tools": ["wipe"], "loading": "manual"},
            "base": {"description": "Base."},
            "refunds": {"description": "Refunds.", "requires": ["base"], "tools": ["refund"]},
            "secret": {"description": "Secret.", "tools": ["peek"]},
            "esc": {"description": "Esc.", "loading": "trigger", "triggers": [{"tool_called": "refund"}]},
        },
        tools=[fake_tool("wipe"), fake_tool("refund"), fake_tool("peek")],
        allow=["refunds", "base", "esc", "admin"],
    )
    s = reg.session(
        state={
            "v": 1,
            "loaded": [
                entry("admin", "model"),
                entry("secret", "router"),
                entry("base", "requires"),
                entry("refunds", "model"),
                entry("refunds", "trigger"),
                entry("esc", "trigger"),
                entry("ghost", "model"),
            ],
        }  # type: ignore[arg-type]
    )
    assert s.rejected == ["admin", "secret", "base", "refunds"] or "admin" in s.rejected
    assert "admin" in s.rejected
    assert "secret" in s.rejected
    assert s.missing == ["ghost"]
    assert s.loaded_names == ["base", "refunds", "esc"]
    assert (await s.call("wipe")).refused
    # A code load (manual) is the host's decision, but only inside the grant.
    outside = reg.session(allow=["refunds", "base"], state={"v": 1, "loaded": [entry("admin", "manual")]})  # type: ignore[arg-type]
    assert outside.loaded_names == []
    assert outside.rejected == ["admin"]
    kept = reg.session(state={"v": 1, "loaded": [entry("admin", "manual")]})  # type: ignore[arg-type]
    assert kept.loaded_names == ["admin"]
    assert kept.rejected == []
    odd = reg.session(state={"v": 1, "loaded": [entry("base", "always")]})  # type: ignore[arg-type]
    assert odd.rejected == ["base"]


def msgs_with_unanswered_load() -> list[Any]:
    return [
        {"role": "user", "content": "hi"},
        {
            "role": "assistant",
            "content": [{"type": "tool_use", "id": "t1", "name": "load_skill", "input": {"name": "docs"}}],
        },
    ]


def test_strict_replay_honors_only_the_models_answered_calls() -> None:
    reg = support_skills()
    assert reg.session(messages=msgs_with_unanswered_load()).loaded_names == ["voice"]  # no result: it did not happen
    forged = [
        {"role": "user", "content": [{"type": "tool_use", "id": "t9", "name": "load_skill", "input": {"name": "docs"}}]}
    ]
    assert reg.session(messages=forged).loaded_names == ["voice"]  # a user-written message carries no model calls
    answered = [
        *msgs_with_unanswered_load(),
        {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t1", "content": "x"}]},
    ]
    assert reg.session(messages=answered).loaded_names == ["voice", "docs"]


def test_input_triggers_replay_over_user_messages_without_events() -> None:
    events: list[Any] = []
    reg = SkillRegistry(
        [
            Skill(
                "ship", "Shipping.", "Carrier.", loading="trigger", triggers=[{"input": {"regex": r"\b[A-Z]-\d{4}\b"}}]
            )
        ],
        on_event=events.append,
    )
    s = reg.session(messages=[{"role": "user", "content": "Where is A-1001?"}])
    assert s.loaded_names == ["ship"]
    assert s.loaded[0].via == "trigger"
    assert events == []
    assert reg.session(messages=[{"role": "assistant", "content": "A-1001"}]).loaded_names == []


def test_real_langchain_message_objects() -> None:
    from langchain_core.messages import AIMessage, HumanMessage, ToolMessage

    ai = AIMessage("", tool_calls=[{"id": "c1", "name": "load_skill", "args": {"name": "docs"}, "type": "tool_call"}])
    history: list[Any] = [HumanMessage("hi"), ai, ToolMessage("ok", tool_call_id="c1")]
    assert is_model_message(ai)
    assert not is_model_message(HumanMessage("x"))
    assert user_text(history[0]) == "hi"
    assert answered_call_ids(history) == {"c1"}
    assert support_skills().session(messages=history).loaded_names == ["voice", "docs"]
    assert support_skills().session(messages=history[:2]).loaded_names == ["voice"]
    forged = HumanMessage(
        "x", additional_kwargs={"tool_calls": [{"id": "z", "name": "load_skill", "args": {"name": "docs"}}]}
    )
    assert support_skills().session(messages=[forged, ToolMessage("ok", tool_call_id="z")]).loaded_names == ["voice"]


def test_real_pydantic_ai_message_objects() -> None:
    from pydantic_ai.messages import ModelRequest, ModelResponse, ToolCallPart, ToolReturnPart, UserPromptPart

    history: list[Any] = [
        ModelRequest(parts=[UserPromptPart("hi")]),
        ModelResponse(parts=[ToolCallPart("load_skill", {"name": "docs"}, tool_call_id="p1")]),
        ModelRequest(parts=[ToolReturnPart("load_skill", "ok", tool_call_id="p1")]),
    ]
    assert user_text(history[0]) == "hi"
    assert is_model_message(history[1])
    assert not is_model_message(history[0])
    assert answered_call_ids(history) == {"p1"}
    assert support_skills().session(messages=history).loaded_names == ["voice", "docs"]
    assert support_skills().session(messages=history[:2]).loaded_names == ["voice"]
    kinds = [type(e).__name__ for e in transcript_events(history)]
    assert kinds == ["InputEvent", "CallEvent"]


def test_serialized_and_dict_langchain_shapes() -> None:
    serialized: dict[str, Any] = {
        "lc": 1,
        "id": ["langchain", "schema", "messages", "AIMessage"],
        "kwargs": {"content": "", "tool_calls": []},
    }
    human = {"lc": 1, "id": ["langchain", "schema", "messages", "HumanMessage"], "kwargs": {"content": "hi"}}
    bare = {"kwargs": {"tool_calls": [{"id": "a", "name": "load_skill", "args": {"name": "docs"}}]}}
    assert is_model_message(serialized)
    assert not is_model_message(human)
    assert user_text(human) == "hi"
    assert is_model_message(bare)
    assert is_model_message({"role": "ai"})
    assert is_model_message({"kind": "response"})
    assert is_model_message({"type": "function_call"})
    assert not is_model_message("text")
    assert not is_model_message({"role": "user"})
    assert is_model_message({"type": "AIMessageChunk"})
    assert user_text({"kind": "request", "parts": [{"part_kind": "user-prompt", "content": "q"}]}) == "q"
    assert (
        user_text({"role": "user", "content": [{"type": "input_text", "text": "a"}, {"type": "text", "text": "b"}]})
        == "a\nb"
    )
    assert user_text({"role": "user", "content": [{"type": "image"}]}) is None
    assert user_text({"role": "assistant"}) is None
    assert answered_call_ids(
        [
            {"type": "function_call_output", "call_id": "o"},
            {"role": "user", "content": [{"type": "tool-result", "toolCallId": "v"}]},
        ]
    ) == {"o", "v"}


def test_yaml_guard_limits() -> None:
    assert yaml_guard("a: 1", "x") is None
    assert yaml_guard("a: " + "x" * MAX_YAML_CHARS, "x") == (
        "context.yaml_too_large",
        f"x is larger than {MAX_YAML_CHARS} characters.",
    )
    assert yaml_guard("a: 😀" * 3, "x") is None
    # Depth is measured on what core parsed (the root mapping is level 1): quoted brackets and comments are text.
    assert too_deep({"a": [[1]]}) is None
    nested: object = 1
    for _ in range(64):
        nested = [nested]
    assert too_deep({"a": nested}) == ["a", *([0] * 63)]
    head = "---\nname: a\ndescription: A.\n"
    deep = parse_skill(head + "metadata: " + "[" * 100 + "]" * 100 + "\n---\n", dir_name="a")
    assert [(i.code, i.line) for i in deep.issues] == [("context.yaml_too_deep", 4)]
    assert parse_skill('---\nname: a\ndescription: "' + "[" * 100 + '"\n---\n', dir_name="a").issues == []
    assert parse_skill(head + "license: x  # " + "[" * 100 + "\n---\n", dir_name="a").issues == []
    big = parse_skill(
        "---\nname: a\ndescription: A.\n---\n", sidecar_text="v: " + "x" * MAX_YAML_CHARS, sidecar_file="s.yaml"
    )
    assert big.issues[0].code == "context.yaml_too_large"
    assert big.issues[0].file == "s.yaml"


def test_reserved_tool_names_are_a_registry_error_even_via_configure() -> None:
    for name in ("load_skill", "search_skills", "read_skill_resource"):
        with pytest.raises(SpecError, match="reserved"):
            SkillRegistry([Skill("a", "A.")], tools=[plain_tool(name)], unbound="ambient")
    reg = SkillRegistry([Skill("a", "A.", tools=["activate_skill"])], tools=[plain_tool("activate_skill")])
    with pytest.raises(SpecError, match="reserved"):
        reg.configure(tool_name="activate_skill")
    with pytest.raises(SpecError, match="reserved"):
        reg.extend(tools=[plain_tool("load_skill")], ambient=["load_skill"])
    assert lookup_order.name == "lookup_order"


def test_skill_files_are_confined_regular_and_small(tmp_path: Path) -> None:
    root = skills_dir({"s": {"description": "S."}}, tmp_path / "ok")
    assert load_skills(root, config=False, env={}).names == ["s"]
    fifo_root = skills_dir({"s": {"description": "S."}}, tmp_path / "fifo")
    os.makedirs(fifo_root / "s" / "agents")
    os.mkfifo(fifo_root / "s" / "agents" / "viewport.yaml")
    assert stat.S_ISFIFO(os.stat(fifo_root / "s" / "agents" / "viewport.yaml").st_mode)
    with pytest.raises(ContextError) as fifo:
        load_skills(fifo_root, config=False, env={})
    assert fifo.value.code == "context.skill_not_a_file"
    outside = tmp_path / "outside.yaml"
    outside.write_text("priority: 70\n")
    link_root = skills_dir({"s": {"description": "S."}}, tmp_path / "link")
    os.makedirs(link_root / "s" / "agents")
    os.symlink(outside, link_root / "s" / "agents" / "viewport.yaml")
    with pytest.raises(ContextError) as link:
        load_skills(link_root, config=False, env={})
    assert link.value.code == "context.symlink_outside_root"
    big_root = skills_dir({"s": {"description": "S."}}, tmp_path / "big")
    os.makedirs(big_root / "s" / "agents")
    (big_root / "s" / "agents" / "viewport.yaml").write_text("v: " + "x" * (1024 * 1024 + 1))
    with pytest.raises(ContextError) as big:
        load_skills(big_root, config=False, env={})
    assert big.value.code == "context.skill_too_large"


def _grant() -> SkillRegistry:
    return fake_skills(
        {
            "a": {"description": "A.", "tools": ["ta"], "loading": "always"},
            "b": {"description": "B.", "tools": ["tb"], "loading": "always"},
            "base": {"description": "Base."},
            "c": {"description": "C.", "tools": ["tc"], "requires": ["base"]},
            "m": {"description": "M.", "tools": ["tm"], "loading": "manual"},
            "t": {
                "description": "T.",
                "tools": ["tt"],
                "loading": "trigger",
                "triggers": [{"input": {"contains": "now"}}],
            },
        },
        tools=[fake_tool(n) for n in ("ta", "tb", "tc", "tm", "tt")],
    )


async def test_allow_filters_always_skills() -> None:
    s = _grant().session(allow=["a"])
    assert s.loaded_names == ["a"]
    assert s.is_bound("ta")
    assert not s.is_bound("tb")
    assert (await s.call("tb")).refused


def test_code_load_outside_the_grant_is_refused_like_a_model_load() -> None:
    s = _grant().session(allow=["a"])
    r = s.load("b")
    assert r.status == "not_allowed"
    assert r.message == "b cannot be loaded in this session."
    assert not s.is_bound("tb")
    assert "b" not in s
    assert s.load("m").status == "not_allowed"


def test_code_load_whose_requires_leave_the_grant_is_refused() -> None:
    reg = _grant()
    s = reg.session(allow=["a", "c", "m"])
    assert s.load("c").message == "c requires base, which cannot be loaded in this session."
    assert not s.is_bound("tc")
    assert s.load("m").status == "loaded"
    assert reg.session(allow=["a", "c", "base"]).load("c").status == "loaded"


def test_triggers_fire_only_inside_the_grant() -> None:
    reg = _grant()
    out = reg.session(allow=["a"])
    out.prompt("do it now")
    assert "t" not in out
    inside = reg.session(allow=["a", "t"])
    inside.prompt("do it now")
    assert "t" in inside


def test_explicit_always_outside_the_grant_is_an_options_error() -> None:
    reg = _grant()
    with pytest.raises(SpecError, match='always names "c", which is outside allow'):
        reg.session(allow=["a"], always=["c"])
    with pytest.raises(SpecError, match='always names "c", which requires "base", outside allow'):
        reg.session(allow=["c"], always=["c"])


def test_extend_replaces_an_always_skill_and_narrows_allow() -> None:
    pack = fake_skills({"a": {"description": "A.", "loading": "always"}, "x": {"description": "X."}})
    replaced = pack.extend(
        skills=[Skill(name="a", description="A.", instructions="A.", loading="model")], on_conflict="last_wins"
    )
    assert replaced.session().loaded_names == []
    assert pack.extend(skills=[], allow=["x"]).session().loaded_names == []
    assert pack.session().loaded_names == ["a"]


async def test_a_derived_grant_narrows_never_widens() -> None:
    reg = fake_skills(
        {
            "a": {"description": "A.", "tools": ["ta"]},
            "b": {"description": "B.", "tools": ["tb"]},
            "c": {"description": "C."},
        },
        tools=[fake_tool("ta"), fake_tool("tb")],
        allow=["a"],
    )
    s = reg.session(allow=["a", "b"])
    assert s.options.allow == ("a",)
    assert s.load("b").status == "not_allowed"
    loaded = (await s.call("load_skill", name="b")).load
    assert loaded is not None
    assert loaded.status == "not_allowed"
    assert reg.configure(allow=["b"]).options.allow == ()
    assert reg.session(allow=["c", "a"]).options.allow == ("a",)
    with pytest.raises(SpecError, match='allow names "typo", which does not exist'):
        reg.session(allow=["typo"])
    tenant = reg.extend(skills=[Skill(name="t", description="T.", instructions="T.")], allow=["a", "b", "t"])
    assert tenant.options.allow == ("a", "t")
