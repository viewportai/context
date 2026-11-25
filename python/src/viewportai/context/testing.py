"""Test helpers for Viewport Context. Public API: documented, typed and semver-covered (FOUNDATIONS 9).

::

    run = await script(load("refunds"), call("issue_refund", order_id="A-1001"), say("Done")).run(session)
    assert session.loaded == ["refunds"]
    assert run.cache_invalidations <= 1
"""

from __future__ import annotations

import atexit
import itertools
import json
import re
import shutil
import tempfile
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING, Any, Literal, Unpack, cast

from viewportai.core import Tool

from .registry import RegistryOptions, SkillRegistry
from .skill import Skill

if TYPE_CHECKING:
    from .prompt import Prompt
    from .session import Session, ToolResult
    from .tokens.counter import TokenCounter, ToolSchema

__all__ = [
    "FakeSkillSpec",
    "Run",
    "Script",
    "Step",
    "call",
    "fake_skills",
    "fake_tool",
    "fixed_counter",
    "load",
    "say",
    "script",
    "skills_dir",
    "word_counter",
]

_WORD_SPLIT = re.compile(r"[ \t\n\r\f\v]+")

FakeSkillSpec = Mapping[str, Any]
"""A skill for ``fake_skills`` and ``skills_dir``, keyed by name: ``description``, ``body`` (or ``instructions``),
``tools``, ``requires``, ``loading``, ``triggers``, ``priority``, ``budget``; ``skills_dir`` also takes ``sidecar``
(text of agents/viewport.yaml) and ``files`` (a mapping of relative path to text)."""


def _words(text: str) -> int:
    """Words: maximal runs of characters other than ASCII space, tab, LF, CR, FF, VT. Identical in TypeScript."""
    return len([w for w in _WORD_SPLIT.split(text) if w])


class _WordCounter:
    name = "words"

    def count(self, text: str) -> int:
        return _words(text)

    def count_tool(self, tool: ToolSchema) -> int:
        return _words(tool["name"]) + _words(tool.get("description") or "")


class _FixedCounter:
    def __init__(self, n: int) -> None:
        self.n = n
        self.name = f"fixed:{n}"

    def count(self, text: str) -> int:
        return self.n if text else 0

    def count_tool(self, tool: ToolSchema) -> int:
        return self.n


def word_counter() -> TokenCounter:
    """One token per word (runs of non-whitespace, ASCII whitespace only); a tool costs the words of its name plus
    its description. Predictable numbers for tests.

    ::

        skills = fake_skills({"a": {"description": "A.", "body": "two words"}}, counter=word_counter())
    """
    return _WordCounter()


def fixed_counter(n: int) -> TokenCounter:
    """Every non-empty text costs ``n`` tokens; every tool costs ``n``."""
    return _FixedCounter(n)


def fake_tool(name: str) -> Tool[Any]:
    """A core tool that returns ``{"tool": name, "args": args}``."""

    async def run(args: dict[str, Any]) -> dict[str, Any]:
        return {"tool": name, "args": args}

    return Tool(
        name=name,
        description=f"Fake {name}.",
        input_schema={"type": "object", "additionalProperties": True},
        execute=run,
    )


def fake_skills(spec: Mapping[str, FakeSkillSpec], **options: Unpack[RegistryOptions]) -> SkillRegistry:
    """An inline registry from a spec, without the file parser. Tools a skill names but ``tools=`` lacks are faked
    (``fake_tool``), so tests stay short.

    ::

        skills = fake_skills({"refunds": {"description": "Refund orders.", "tools": ["issue_refund"]}})
    """
    skills: list[Skill] = []
    for name, s in spec.items():
        skills.append(
            Skill(
                name,
                s["description"],
                s.get("body", s.get("instructions", "")),
                tools=s.get("tools"),
                requires=s.get("requires"),
                loading=s.get("loading"),
                triggers=s.get("triggers"),
                priority=s.get("priority"),
                budget=s.get("budget"),
            )
        )
    given = options.get("tools") or []
    given_tools: list[Tool[Any]] = (
        list(given.values()) if isinstance(given, Mapping) else list(given)  # type: ignore[arg-type]
    )
    have = {t.name for t in given_tools}
    missing = [fake_tool(t) for t in dict.fromkeys(t for s in skills for t in s.tools) if t not in have]
    merged: RegistryOptions = {**options, "tools": [*given_tools, *missing]}
    return SkillRegistry(skills, **merged)


_TEMP_DIRS: list[Path] = []


def _remove_temp_dirs() -> None:
    for d in _TEMP_DIRS:
        shutil.rmtree(d, ignore_errors=True)


def _temp_dir() -> Path:
    """A fresh temp directory that is removed when the process exits."""
    if not _TEMP_DIRS:
        atexit.register(_remove_temp_dirs)
    path = Path(tempfile.mkdtemp(prefix="viewport-skills-"))
    _TEMP_DIRS.append(path)
    return path


def skills_dir(spec: Mapping[str, FakeSkillSpec], root: str | Path | None = None) -> Path:
    """Write real SKILL.md files (plus optional sidecar and extra files) into a directory and return it, so tests
    exercise the real parser. Without ``root`` a fresh temp directory is made and removed when the process exits.

    ::

        skills = load_skills(skills_dir({"refunds": {"description": "Refund orders.", "tools": ["issue_refund"]}}))
    """
    base = Path(root) if root is not None else _temp_dir()
    for name, s in spec.items():
        directory = base / name
        directory.mkdir(parents=True, exist_ok=True)
        fm = [f"name: {name}", f"description: {json.dumps(s['description'])}"]
        if s.get("tools"):
            fm.append(f"tools: [{', '.join(s['tools'])}]")
        if s.get("requires"):
            fm.append(f"requires: [{', '.join(s['requires'])}]")
        if s.get("loading"):
            fm.append(f"loading: {s['loading']}")
        if s.get("priority") is not None:
            fm.append(f"priority: {s['priority']}")
        if s.get("budget") is not None:
            fm.append(f"budget: {s['budget']}")
        if s.get("triggers"):
            fm.append(f"triggers: {json.dumps(s['triggers'])}")
        body = s.get("body", s.get("instructions", ""))
        (directory / "SKILL.md").write_text("---\n" + "\n".join(fm) + f"\n---\n{body}\n", encoding="utf-8")
        if s.get("sidecar") is not None:
            (directory / "agents").mkdir(parents=True, exist_ok=True)
            (directory / "agents" / "viewport.yaml").write_text(s["sidecar"], encoding="utf-8")
        files: Mapping[str, str] = s.get("files") or {}
        for rel, text in files.items():
            target = directory / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text(text, encoding="utf-8")
    return base


@dataclass(frozen=True, slots=True)
class Step:
    """One scripted model step."""

    kind: Literal["load", "call", "say"]
    skill: str = ""
    tool: str = ""
    args: dict[str, Any] = field(default_factory=dict[str, Any])
    text: str = ""


def load(skill: str) -> Step:
    """The model calls ``load_skill``."""
    return Step("load", skill=skill)


def call(tool: str, **args: Any) -> Step:  # noqa: ANN401 - tool arguments
    """The model calls a tool."""
    return Step("call", tool=tool, args=args)


def say(text: str) -> Step:
    """The model answers with text and the run ends."""
    return Step("say", text=text)


def script(*steps: Step) -> Script:
    """A scripted model: replays steps through ``session.call``, building a prompt before each step. No framework,
    no key.

    ::

        run = await script(load("refunds"), call("issue_refund", order_id="A-1001"), say("Done")).run(session)
    """
    return Script(steps)


@dataclass(frozen=True, slots=True)
class Script:
    """A list of scripted model steps. Run it against a session with ``run()``."""

    steps: tuple[Step, ...]

    async def run(self, session: Session, input: str = "Scripted input.") -> Run:
        """Run against a session with an optional first user input. No framework, no model, no key."""
        prompts: list[Prompt] = []
        results: list[ToolResult] = []
        messages: list[object] = []
        output: str | None = None
        i = 0
        for step in self.steps:
            # The first prompt carries the input (renderers append it as the user turn); later ones the history.
            prompts.append(
                session.prompt(input, messages=[]) if i == 0 else session.prompt(None, messages=list(messages))
            )
            if i == 0:
                messages.append({"role": "user", "content": input})
            if step.kind == "say":
                output = step.text
                messages.append({"role": "assistant", "content": step.text})
                break
            name = session.options.tool_name if step.kind == "load" else step.tool
            args: dict[str, Any] = {"name": step.skill} if step.kind == "load" else step.args
            i += 1  # noqa: SIM113 - the first-step test above needs the count before the loop ends
            call_id = f"call_{i}"
            messages.append(
                {"role": "assistant", "content": [{"type": "tool_use", "id": call_id, "name": name, "input": args}]}
            )
            r = await session.dispatch(name, args, call_id=call_id)
            results.append(r)
            messages.append(
                {"role": "user", "content": [{"type": "tool_result", "tool_use_id": call_id, "content": r.content}]}
            )
        return Run(session, prompts, results, messages, output)

    def tool_calls(self, tool_name: str = "load_skill") -> list[tuple[str, dict[str, Any]]]:
        """The tool calls this script makes, as ``(name, args)``, for building framework model fakes."""
        return [
            (tool_name, {"name": s.skill}) if s.kind == "load" else (s.tool, s.args)
            for s in self.steps
            if s.kind != "say"
        ]

    @property
    def final_text(self) -> str | None:
        """The final text, if the script ends with ``say``."""
        last = self.steps[-1] if self.steps else None
        return last.text if last is not None and last.kind == "say" else None


@dataclass(frozen=True, slots=True)
class Run:
    """The record of a scripted run."""

    session: Session
    prompts: Sequence[Prompt]
    """The prompt built before each model step."""
    results: Sequence[ToolResult]
    messages: Sequence[object]
    """The conversation, in Anthropic message shape."""
    output: str | None

    @property
    def cache_invalidations(self) -> int:
        """Prefix breaks between consecutive steps, judged by the generic prefix digests."""
        return sum(1 for a, b in zip(self.prompts, self.prompts[1:], strict=False) if not a.shares_prefix_with(b))

    def cache_invalidations_for(self, provider: Literal["anthropic", "openai", "gemini", "generic"]) -> int:
        """Prefix breaks as a provider would see them: any change to the rendered tools array or to a cached system
        block between consecutive steps counts as one invalidation."""
        keys: list[str] = []
        for p in self.prompts:
            r = p.render(provider)
            sys_ = r.get("system")
            if isinstance(sys_, list):
                cached: Any = [b for b in cast("list[dict[str, Any]]", sys_) if b.get("cache_control")]
            else:
                cached = r.get("instructions") or r.get("systemInstruction") or sys_
            keys.append(json.dumps([r.get("tools"), cached], sort_keys=True))
        return sum(1 for a, b in itertools.pairwise(keys) if a != b)
