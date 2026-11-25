"""``viewport-context``: lint, inspect, render and export skill folders. No framework dependency; ``main(argv, io)`` is
the whole CLI, so it is tested in-process.

::

    viewport-context lint skills --portable
    viewport-context inspect skills --counter tiktoken:o200k_base
    viewport-context prompt skills --load refunds --input "My order arrived damaged." --render anthropic
    viewport-context export skills --portable --out dist/skills
"""

from __future__ import annotations

import os
import sys
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, Final, cast

from viewportai.core import SpecError, Tool, stable_json

from .config import env_config, load_config
from .export import export_skills
from .lint import LintIssue
from .registry import SkillRegistry, load_skills
from .skill import parse_skill
from .source import RawSkill, from_dir

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping, Sequence

__all__ = ["CliIo", "main", "parse_args"]

USAGE: Final = """Usage: viewport-context <command> [dir] [options]

Commands:
  lint [dir] [--portable] [--json]           Validate skills; --portable flags keys strict Agent Skills consumers reject
  inspect [dir] [--counter name]             Catalog and per-skill token table
  prompt [dir] [--load name]... [--input text] [--render anthropic|openai|gemini|generic] [--budget n] [--expose mode]
                                             Print the request a session would send
  export [dir] --out dir [--portable]        Write Agent Skills-clean copies

dir defaults to the skills directories from pyproject.toml or VIEWPORT_CONTEXT_SKILLS, else ./skills.
Tools are not available to the CLI: skills' tools are stubbed, so tool token counts are approximate.
"""

_BOOLEAN_FLAGS: Final = frozenset({"portable", "json", "help"})


@dataclass(slots=True)
class CliIo:
    """Where the CLI writes, and the environment it runs in."""

    stdout: Callable[[str], object]
    stderr: Callable[[str], object]
    cwd: str | None = None
    """Working directory. Default: the process working directory."""
    env: Mapping[str, str] | None = None
    """Environment. Default ``os.environ``."""


class UsageError(Exception):
    """A command line the CLI cannot make sense of (exit code 2)."""


@dataclass(frozen=True, slots=True)
class Args:
    """A parsed command line."""

    command: str | None
    positional: list[str] = field(default_factory=list[str])
    flags: dict[str, list[str]] = field(default_factory=dict[str, list[str]])


def parse_args(argv: Sequence[str]) -> Args:
    """Parse ``cmd pos --flag value --flag=value --bool``."""
    positional: list[str] = []
    flags: dict[str, list[str]] = {}
    i = 0
    while i < len(argv):
        a = argv[i]
        i += 1
        if a == "-h":
            flags["help"] = ["true"]
            continue
        if not a.startswith("--"):
            positional.append(a)
            continue
        name, eq, inline_value = a[2:].partition("=")
        if eq:
            value = inline_value
        elif name in _BOOLEAN_FLAGS:
            value = "true"
        else:
            if i >= len(argv) or argv[i].startswith("--"):
                raise UsageError(f"--{name} needs a value.")
            value = argv[i]
            i += 1
        flags.setdefault(name, []).append(value)
    return Args(positional[0] if positional else None, positional[1:], flags)


def main(argv: Sequence[str] | None = None, io: CliIo | None = None) -> int:
    """Run the CLI. Returns the exit code: 0 success, 1 problems found (lint errors, invalid skills), 2 usage errors.

    ::

        code = main(["lint", "skills"], CliIo(stdout=print, stderr=print))
    """
    args_in = sys.argv[1:] if argv is None else argv
    out = io or CliIo(stdout=sys.stdout.write, stderr=sys.stderr.write)
    try:
        args = parse_args(args_in)
    except UsageError as err:
        out.stderr(f"{err}\n\n{USAGE}")
        return 2
    if "help" in args.flags or args.command is None or args.command == "help":
        out.stdout(USAGE)
        return 2 if args.command is None and "help" not in args.flags else 0
    commands: dict[str, Callable[[Args, CliIo], int]] = {
        "lint": _lint,
        "inspect": _inspect,
        "prompt": _prompt,
        "export": _export,
    }
    run = commands.get(args.command)
    if run is None:
        out.stderr(f'Unknown command "{args.command}".\n\n{USAGE}')
        return 2
    try:
        return run(args, out)
    except UsageError as err:
        out.stderr(f"{err}\n\n{USAGE}")
        return 2
    except SpecError as err:
        out.stderr(_format_issues([_as_error(i) for i in err.issues]) + "\n")
        return 1
    except Exception as err:
        out.stderr(f"{err}\n")
        return 1


def _as_error(i: Any) -> LintIssue:  # noqa: ANN401 - a SpecIssue
    return LintIssue(i.path, i.code, i.message, i.suggestion, i.file, i.line, i.column, "error")


def _one(args: Args, name: str) -> str | None:
    values = args.flags.get(name)
    return values[-1] if values else None


def _stub_tool(name: str) -> Tool[Any]:
    async def run(_args: dict[str, Any]) -> None:
        raise RuntimeError(f"{name} is a stub in the viewport-context CLI.")

    return Tool(name=name, description="", input_schema={"type": "object"}, execute=run)


def _default_dirs(cwd: str, env: Mapping[str, str]) -> list[str]:
    from_env = env_config(env).get("skills")
    if from_env:
        return list(from_env)
    skills = load_config(cwd=cwd).context.get("skills")
    if skills is None:
        return ["skills"]
    return [skills] if isinstance(skills, str) else list(cast("list[str]", skills))


def _resolve(cwd: str, p: str) -> str:
    return p if os.path.isabs(p) else os.path.join(cwd.rstrip("/\\"), p)


class _Raw:
    """A source whose skills were read once, so the CLI can stub the tools they bind before loading."""

    def __init__(self, label: str, raw: list[Any], reader: Any) -> None:  # noqa: ANN401
        self.label = label
        self._raw = raw
        if reader is not None:
            self.read_resource = reader

    def read(self) -> list[Any]:
        return list(self._raw)


def _load(args: Args, io: CliIo, **extra: Any) -> SkillRegistry:  # noqa: ANN401 - registry options
    cwd = io.cwd or os.getcwd()
    env = io.env if io.env is not None else os.environ
    dirs = args.positional or _default_dirs(cwd, env)
    sources: list[Any] = []
    tool_names: set[str] = set()
    for d in dirs:
        src = from_dir(_resolve(cwd, d))
        raw = src.read()
        for r in raw:
            if isinstance(r, RawSkill):
                parsed = parse_skill(
                    r.text,
                    strict=False,
                    resources=r.resources,
                    sidecar_text=r.sidecar_text,
                    sidecar_file=r.sidecar_file,
                )
                if parsed.skill is not None:
                    tool_names.update(parsed.skill.tools)
        sources.append(_Raw(src.label, list(raw), src.read_resource))
    tools = [_stub_tool(n) for n in sorted(tool_names)]
    return load_skills(sources, cwd=cwd, env=env, tools=tools, **extra)


def _format_issues(issues: Sequence[LintIssue]) -> str:
    lines: list[str] = []
    for i in issues:
        where = ":".join(str(x) for x in (i.file, i.line, i.column) if x is not None)
        path = f" {i.path}" if i.path else ""
        lines.append(f"{where + ' ' if where else ''}{i.severity} {i.code}{path}: {i.message}")
    return "\n".join(lines)


def _lint(args: Args, io: CliIo) -> int:
    count = 0
    try:
        registry = _load(args, io)
        count = registry.size
        issues = registry.lint(portable=_one(args, "portable") == "true")
    except SpecError as err:
        issues = [_as_error(i) for i in err.issues]
    errors = sum(1 for i in issues if i.severity == "error")
    if _one(args, "json") == "true":
        payload = {
            "errors": errors,
            "issues": [_issue_json(i) for i in issues],
            "skills": count,
            "warnings": len(issues) - errors,
        }
        io.stdout(f"{stable_json(payload, indent=2)}\n")
    else:
        if issues:
            io.stdout(f"{_format_issues(issues)}\n")
        io.stdout(f"{count} skills, {errors} errors, {len(issues) - errors} warnings\n")
    return 1 if errors > 0 else 0


def _issue_json(i: LintIssue) -> dict[str, Any]:
    out: dict[str, Any] = {"severity": i.severity, "path": i.path, "code": i.code, "message": i.message}
    for key in ("skill", "file", "line", "column", "suggestion"):
        value = getattr(i, key)
        if value is not None:
            out[key] = value
    return out


def _inspect(args: Args, io: CliIo) -> int:
    counter = _one(args, "counter")
    registry = _load(args, io, **({} if counter is None else {"counter": counter}))
    c = registry.options.counter
    rows = [["skill", "loading", "priority", "catalog", "instructions", "tools", "binds"]]
    totals = [0, 0, 0]
    for s in registry:
        t = registry.tokens(s.name)
        totals[0] += t.catalog
        totals[1] += t.instructions
        totals[2] += t.tools
        rows.append(
            [s.name, s.loading, str(s.priority), str(t.catalog), str(t.instructions), str(t.tools), ", ".join(s.tools)]
        )
    rows.append(["total", "", "", str(totals[0]), str(totals[1]), str(totals[2]), ""])
    widths = [max(len(r[i]) for r in rows) for i in range(len(rows[0]))]
    numeric = {2, 3, 4, 5}
    lines = [
        "  ".join(cell.rjust(widths[i]) if i in numeric else cell.ljust(widths[i]) for i, cell in enumerate(r)).rstrip()
        for r in rows
    ]
    p = registry.session().prompt()
    io.stdout(
        "\n".join(lines)
        + f"\n\ncounter: {c.name}; tool schemas are stubs (the CLI has no tools)\nempty session: {p.budget}\n"
    )
    return 0


def _prompt(args: Args, io: CliIo) -> int:
    extra: dict[str, Any] = {}
    budget = _one(args, "budget")
    expose = _one(args, "expose")
    if budget is not None:
        try:
            n = int(budget)
        except ValueError:
            n = -1
        if n < 0:
            raise UsageError("--budget must be a non-negative integer.")
        extra["budget"] = n
    if expose is not None:
        if expose not in ("auto", "bound", "deferred", "allowed"):
            raise UsageError("--expose must be auto, bound, deferred or allowed.")
        extra["expose"] = expose
    registry = _load(args, io, **extra)
    session = registry.session()
    for n_ in [x for v in args.flags.get("load", []) for x in v.split(",") if x]:
        r = session.load(n_)
        if r.status not in ("loaded", "already_loaded"):
            io.stderr(f"{n_}: {r.message or r.status}\n")
    p = session.prompt(_one(args, "input"))
    render = _one(args, "render")
    if render is not None:
        io.stdout(f"{stable_json(p.render(render), indent=2)}\n")
    else:
        io.stdout(f"{p.explain()}\n\n{p.system}\n")
    return 0 if p.budget.ok else 1


def _export(args: Args, io: CliIo) -> int:
    out = _one(args, "out")
    if out is None:
        raise UsageError("export needs --out <dir>.")
    registry = _load(args, io)
    result = export_skills(registry, _resolve(io.cwd or os.getcwd(), out), portable=_one(args, "portable") == "true")
    for o in result.omitted:
        io.stderr(f'{o.skill}: left out "{o.key}" (not an Agent Skills field)\n')
    io.stdout(f"wrote {len(result.files)} files to {out}\n")
    return 0


if __name__ == "__main__":  # pragma: no cover
    sys.exit(main())
