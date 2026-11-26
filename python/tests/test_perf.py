"""DESIGN 10 scale targets, measured: a 1,000-skill registry loads from disk in under 500 ms with the estimator, and
``prompt()`` takes under 1 ms (p50) with 50 skills loaded. Timings print (``pytest -s tests/test_perf.py``). The
targets fail the run only where ``VIEWPORT_PERF_ENFORCE=1`` (a quiet machine: ``VIEWPORT_PERF_ENFORCE=1 make perf``);
elsewhere, CI included, a miss is a warning,
because a shared machine's load says nothing about the code. ``VIEWPORT_PERF_SLACK`` (default 1) scales the limits.
Timing tests run alone, not in the default suite: ``pytest -m perf``."""

from __future__ import annotations

import os
import statistics
import time
import warnings
from typing import TYPE_CHECKING, Any

import pytest
from viewportai.core import Tool

from viewportai.context import load_skills

if TYPE_CHECKING:
    from pathlib import Path

SLACK = float(os.environ.get("VIEWPORT_PERF_SLACK", "1"))
ENFORCE = os.environ.get("VIEWPORT_PERF_ENFORCE") == "1"


def within_target(value: float, limit: float, what: str) -> None:
    """Fail in CI (``VIEWPORT_PERF_ENFORCE=1``); warn elsewhere."""
    if value < limit * SLACK:
        return
    message = f"{what}: {value:.3f} ms, target {limit} ms"
    if ENFORCE:
        pytest.fail(message)
    warnings.warn(f"{message} (not enforced outside CI)", stacklevel=2)


WORDS = "Look up the order, check the policy, and explain each step to the customer in plain words."


def tool(name: str) -> Tool[Any]:
    async def run(_args: dict[str, Any]) -> str:
        return "ok"

    return Tool(
        name=name,
        description=f"Tool {name}: {WORDS}",
        input_schema={
            "type": "object",
            "properties": {"id": {"type": "string"}, "amount": {"type": "number", "minimum": 0.5}},
            "required": ["id"],
        },
        execute=run,
    )


def corpus(root: Path, n: int) -> list[Tool[Any]]:
    tools: list[Tool[Any]] = []
    for i in range(n):
        name = f"skill-{i:04d}"
        tools.append(tool(f"tool_{i}"))
        (root / name / "references").mkdir(parents=True)
        body = "\n".join(f"{k + 1}. {WORDS}" for k in range(12))
        (root / name / "SKILL.md").write_text(
            f"---\nname: {name}\ndescription: Skill {i}. {WORDS}\ntools: [tool_{i}]\npriority: {i % 100}\n---\n"
            f"# {name}\n\n{body}\n"
        )
        (root / name / "references" / "notes.md").write_text("notes")
    return tools


@pytest.mark.perf
def test_a_thousand_skills_load_from_disk_in_under_500_ms(tmp_path: Path) -> None:
    tools = corpus(tmp_path, 1000)
    times: list[float] = []
    for _ in range(3):
        t0 = time.perf_counter()
        registry = load_skills(tmp_path, tools=tools, config=False, env={})
        times.append((time.perf_counter() - t0) * 1000)
        assert registry.size == 1000
    best = min(times)
    print(f"TIMING python: 1,000-skill registry load: best {best:.0f} ms (runs {', '.join(f'{t:.0f}' for t in times)})")
    within_target(best, 500, "1,000-skill registry load (best of 3)")


@pytest.mark.perf
async def test_prompt_p50_under_1_ms_with_50_skills_loaded(tmp_path: Path) -> None:
    tools = corpus(tmp_path, 64)
    registry = load_skills(tmp_path, tools=tools, config=False, env={}, budget=200_000, on_over_budget="evict")
    session = registry.session()
    for i in range(50):
        name = f"skill-{i:04d}"
        if i % 2 == 0:
            session.load(name)
        else:
            await session.call("load_skill", name=name)
    assert len(session.loaded_names) == 50
    session.prompt("warm up")
    times: list[float] = []
    for _ in range(300):
        t0 = time.perf_counter()
        session.prompt(None, extra={"date": "2026-11-25"})
        times.append((time.perf_counter() - t0) * 1000)
    p50 = statistics.median(times)
    print(f"TIMING python: prompt() with 50 skills loaded: p50 {p50:.3f} ms")
    within_target(p50, 1, "prompt() p50 with 50 skills loaded")
