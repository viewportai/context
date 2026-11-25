"""Runs every case of every suite in spec/conformance against the Python implementation and compares to ``expect``
exactly. The TypeScript implementation is the reference; a vector that looks wrong is reported, never edited."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import TYPE_CHECKING, Any

import pytest
from viewportai.core import Tool, jcs_digest, stable_json

from viewportai.context import (
    Session,
    SkillRegistry,
    count_tool,
    estimate_tokens,
    first_sentence,
    normalize_text,
    parse_skill,
    tool_text,
    truncate_text,
)
from viewportai.context import Skill as SkillValue
from viewportai.context.testing import word_counter
from viewportai.context.tokens.counter import estimate

if TYPE_CHECKING:
    from collections.abc import Mapping

    from viewportai.context.prompt import Prompt

ROOT = Path(__file__).resolve().parents[2] / "spec" / "conformance"
SUITES = ["skills", "tools", "text", "prompt", "loads", "transcript"]


def read_suite(name: str) -> list[dict[str, Any]]:
    return json.loads((ROOT / name / "vectors.json").read_text("utf-8"))["cases"]


def plain(v: Any) -> Any:
    """Round-trip through JSON so values compare as plain data."""
    return json.loads(json.dumps(v))


def counter_of(name: object) -> Any:
    if name is None or name == "estimate":
        return estimate()
    if name == "words":
        return word_counter()
    raise AssertionError(f"unknown conformance counter {name}")


def tool_of(t: dict[str, Any]) -> Tool[Any]:
    name = t["name"]

    async def run(_args: dict[str, Any]) -> str:
        return f"{name} ok"

    return Tool(name=name, description=t.get("description"), input_schema=t["input_schema"], execute=run)


OPTION_KEYS = {
    "budget",
    "expose",
    "catalog",
    "catalog_limit",
    "on_over_budget",
    "always",
    "required",
    "allow",
    "resources",
    "tool_name",
    "instructions",
    "ambient",
    "unbound",
    "router",
}


def options_of(o: dict[str, Any] | None) -> dict[str, Any]:
    out: dict[str, Any] = {}
    for k, v in (o or {}).items():
        if k == "counter":
            out["counter"] = counter_of(v)
        elif k in OPTION_KEYS:
            out[k] = v
        else:
            raise AssertionError(f"unknown conformance option {k}")
    return out


def registry_of(inp: dict[str, Any], events: list[Any] | None = None) -> SkillRegistry:
    r = inp["registry"]
    extra: dict[str, Any] = {}
    if events is not None:

        def listen(e: Mapping[str, Any]) -> None:
            events.append(plain(e))

        extra["on_event"] = listen
    return SkillRegistry(
        [SkillValue(**s) for s in r["skills"]],
        tools=[tool_of(t) for t in r.get("tools", [])],
        **options_of({"counter": "estimate", **r.get("options", {})}),
        **extra,
    )


def prompt_record(p: Prompt) -> dict[str, Any]:
    return {
        **plain(p.to_dict()),
        "render": {
            "anthropic": stable_json(p.render("anthropic")),
            "anthropic_bound": stable_json(p.render("anthropic", expose="bound", cache_ttl="1h")),
            "openai": stable_json(p.render("openai", cache_key=True)),
            "openai_allowed": stable_json(p.render("openai", expose="allowed")),
            "openai_chat": stable_json(p.render("openai", api="chat", expose="allowed")),
            "gemini": stable_json(p.render("gemini")),
            "generic": stable_json(p.render("generic")),
        },
    }


async def run_step(session: Session, step: dict[str, Any]) -> Any:
    op = step["op"]
    if op == "load":
        try:
            return {"result": plain(session.load(step["skill"]).to_dict())}
        except Exception as err:
            return {"error": getattr(err, "code", None)}
    if op == "unload":
        try:
            return {"result": session.unload(step["skill"])}
        except Exception as err:
            return {"error": getattr(err, "code", None)}
    if op == "call":
        r = await session.dispatch(step["tool"], step.get("args") or {}, call_id=step.get("call_id"))
        return plain(r.to_dict())
    if op == "next_step":
        session.next_step()
        return {"result": True}
    if op == "parallel":
        rs = await asyncio.gather(*(session.dispatch(c["tool"], c.get("args") or {}) for c in step["calls"]))
        return [plain(r.to_dict()) for r in rs]
    if op == "prompt":
        p = session.prompt(step.get("input"), messages=step.get("messages"), extra=step.get("extra"))
        return prompt_record(p)
    if op == "state":
        return plain(
            {
                "state": session.state,
                "loaded": [{"name": x.name, "via": x.via, "tier": x.tier, "tokens": x.tokens} for x in session.loaded],
                "visible": session.visible_tool_names,
            }
        )
    if op == "sync":
        session.sync(step["messages"])
        return plain({"loaded": session.loaded_names, "visible": session.visible_tool_names})
    raise AssertionError(f"unknown op {op}")


async def compute(suite: str, inp: dict[str, Any]) -> Any:
    if suite == "skills":
        r = parse_skill(
            inp["skill_md"],
            file=inp.get("file"),
            dir_name=inp.get("dir_name"),
            sidecar_text=inp.get("sidecar"),
            sidecar_file="agents/viewport.yaml" if inp.get("sidecar") is not None else None,
            resources=inp.get("resources"),
            strict=inp.get("strict", True),
        )

        def issue(i: Any) -> dict[str, Any]:
            out: dict[str, Any] = {"path": i.path, "code": i.code}
            if i.line is not None:
                out["line"] = i.line
            return out

        out: dict[str, Any] = {"issues": [issue(i) for i in r.issues], "warnings": [issue(i) for i in r.warnings]}
        if r.skill is not None:
            out["skill"] = r.skill.to_dict()
        return plain(out)
    if suite == "tools":
        t = inp["tool"]
        schema: dict[str, Any] = {"name": t["name"], "input_schema": t["input_schema"]}
        if t.get("description") is not None:
            schema["description"] = t["description"]
        return {
            "text": tool_text(schema),  # type: ignore[arg-type]
            "digest": jcs_digest(schema),
            "estimate": count_tool(estimate(), schema),  # type: ignore[arg-type]
            "words": count_tool(word_counter(), schema),  # type: ignore[arg-type]
        }
    if suite == "text":
        count = counter_of(inp.get("counter")).count
        if inp["fn"] == "first_sentence":
            return first_sentence(inp["text"])
        if inp["fn"] == "normalize":
            return normalize_text(inp["text"])
        if inp["fn"] == "truncate":
            return truncate_text(inp["text"], inp["cap"], count)
        raise AssertionError(inp["fn"])
    events: list[Any] = []
    registry = registry_of(inp, events)
    init = options_of(inp.get("session"))
    if inp.get("state") is not None:
        init["state"] = inp["state"]
    if inp.get("messages") is not None:
        init["messages"] = inp["messages"]
    session = registry.session(**init)
    steps: list[Any] = []
    events.clear()
    for step in inp.get("steps", []):
        output = await run_step(session, step)
        steps.append({"output": output, "events": list(events)})
        events.clear()
    return {"registry_digest": registry.digest, "steps": steps}


CASES = [(s, c) for s in SUITES for c in read_suite(s)]


@pytest.mark.parametrize(("suite", "case"), CASES, ids=[f"{s}:{c['id']}" for s, c in CASES])
async def test_conformance(suite: str, case: dict[str, Any]) -> None:
    assert "expect" in case, f"{case['id']} has no expectation"
    assert await compute(suite, case["input"]) == case["expect"]


def test_estimate_vectors() -> None:
    vectors = json.loads((ROOT / "estimate" / "vectors.json").read_text("utf-8"))["vectors"]
    assert vectors
    for v in vectors:
        assert estimate_tokens(v["text"]) == v["tokens"], v["text"]
