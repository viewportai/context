from __future__ import annotations

import json
from typing import TYPE_CHECKING

import pytest

from viewportai.context import cli
from viewportai.context.cli import CliIo, main, parse_args
from viewportai.context.testing import skills_dir

if TYPE_CHECKING:
    from pathlib import Path


class Out:
    def __init__(self, cwd: Path | None = None, env: dict[str, str] | None = None) -> None:
        self.out: list[str] = []
        self.err: list[str] = []
        self.io = CliIo(stdout=self.out.append, stderr=self.err.append, cwd=str(cwd) if cwd else None, env=env or {})

    @property
    def stdout(self) -> str:
        return "".join(self.out)

    @property
    def stderr(self) -> str:
        return "".join(self.err)


@pytest.fixture
def skills_root(tmp_path: Path) -> Path:
    skills_dir(
        {
            "orders": {"description": "Look up orders.", "body": "Look it up.", "tools": ["lookup_order"]},
            "refunds": {
                "description": "Issue refunds.",
                "body": "Be careful.",
                "tools": ["issue_refund"],
                "requires": ["orders"],
                "files": {"references/policy.md": "policy"},
            },
            "voice": {"description": "Tone.", "body": "Warm.", "loading": "always"},
        },
        tmp_path / "skills",
    )
    return tmp_path


def test_parse_args() -> None:
    a = parse_args(["lint", "dir", "--portable", "--counter=estimate", "--load", "a", "--load", "b", "-h"])
    assert a.command == "lint"
    assert a.positional == ["dir"]
    assert a.flags == {"portable": ["true"], "counter": ["estimate"], "load": ["a", "b"], "help": ["true"]}
    with pytest.raises(cli.UsageError):
        parse_args(["prompt", "--input"])
    with pytest.raises(cli.UsageError):
        parse_args(["prompt", "--input", "--render"])


def test_usage_and_unknown_commands() -> None:
    o = Out()
    assert main([], o.io) == 2
    assert "Usage: viewport-context" in o.stdout
    o = Out()
    assert main(["--help"], o.io) == 0
    assert "Commands:" in o.stdout
    o = Out()
    assert main(["help"], o.io) == 0
    o = Out()
    assert main(["bogus"], o.io) == 2
    assert 'Unknown command "bogus"' in o.stderr
    o = Out()
    assert main(["lint", "--counter"], o.io) == 2
    assert "needs a value" in o.stderr


def test_lint_ok_json_and_errors(skills_root: Path) -> None:
    o = Out(skills_root)
    assert main(["lint"], o.io) == 0
    assert "3 skills, 0 errors, 0 warnings" in o.stdout
    o = Out(skills_root)
    assert main(["lint", "--json"], o.io) == 0
    assert json.loads(o.stdout) == {"errors": 0, "issues": [], "skills": 3, "warnings": 0}
    o = Out(skills_root)
    (skills_root / "skills" / "bad").mkdir()
    (skills_root / "skills" / "bad" / "SKILL.md").write_text("no frontmatter")
    assert main(["lint"], o.io) == 1
    assert "context.frontmatter_missing" in o.stdout
    assert "1 errors" in o.stdout
    o = Out(skills_root)
    assert main(["lint", "--json"], o.io) == 1
    assert json.loads(o.stdout)["errors"] == 1


def test_lint_portable_flags_viewport_keys(skills_root: Path) -> None:
    o = Out(skills_root)
    assert main(["lint", "--portable"], o.io) == 1
    assert "context.not_portable" in o.stdout


def test_missing_directory_is_exit_1(tmp_path: Path) -> None:
    o = Out(tmp_path)
    assert main(["lint", "nowhere"], o.io) == 1
    assert "does not exist" in o.stderr


def test_inspect_table(skills_root: Path) -> None:
    o = Out(skills_root)
    assert main(["inspect", "--counter", "estimate"], o.io) == 0
    assert "skill" in o.stdout
    assert "refunds" in o.stdout
    assert "total" in o.stdout
    assert "counter: estimate" in o.stdout
    assert "empty session:" in o.stdout


def test_prompt_command(skills_root: Path) -> None:
    o = Out(skills_root)
    assert main(["prompt", "--load", "refunds", "--input", "hi"], o.io) == 0
    assert "skill:refunds" in o.stdout
    assert '<skill name="voice">' in o.stdout
    o = Out(skills_root)
    assert main(["prompt", "--load", "nope"], o.io) == 1
    assert 'No skill named "nope"' in o.stderr
    o = Out(skills_root)
    assert main(["prompt", "--budget", "5", "--load", "orders"], o.io) == 1
    assert "orders:" in o.stderr
    o = Out(skills_root)
    assert main(["prompt", "--render", "anthropic", "--expose", "deferred"], o.io) == 0
    assert "defer_loading" in o.stdout
    assert json.loads(o.stdout)["system"]
    o = Out(skills_root)
    assert main(["prompt", "--budget", "10"], o.io) == 1
    for flags in (["--budget", "x"], ["--expose", "sometimes"]):
        o = Out(skills_root)
        assert main(["prompt", *flags], o.io) == 2


def test_export_command(skills_root: Path) -> None:
    o = Out(skills_root)
    assert main(["export"], o.io) == 2
    assert "needs --out" in o.stderr
    o = Out(skills_root)
    assert main(["export", "--out", "dist/plain"], o.io) == 0
    assert "wrote" in o.stdout
    text = (skills_root / "dist" / "plain" / "refunds" / "SKILL.md").read_text()
    assert 'tools: ["issue_refund"]' in text
    assert (skills_root / "dist" / "plain" / "refunds" / "references" / "policy.md").exists()
    o = Out(skills_root)
    assert main(["export", "--out", "dist/portable", "--portable"], o.io) == 0
    portable = skills_root / "dist" / "portable" / "refunds"
    assert "tools" not in (portable / "SKILL.md").read_text()
    assert (portable / "agents" / "viewport.yaml").read_text().startswith("tools:")


def test_default_dirs_from_env_and_config(skills_root: Path) -> None:
    o = Out(skills_root, {"VIEWPORT_CONTEXT_SKILLS": str(skills_root / "skills")})
    assert main(["lint"], o.io) == 0
    (skills_root / "pyproject.toml").write_text('[tool.viewport.context]\nskills = ["skills"]\n')
    o = Out(skills_root)
    assert main(["lint"], o.io) == 0
    (skills_root / "pyproject.toml").write_text('[tool.viewport.context]\nskills = "skills"\n')
    o = Out(skills_root)
    assert main(["lint"], o.io) == 0


def test_main_uses_process_argv(monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]) -> None:
    monkeypatch.setattr("sys.argv", ["viewport-context", "--help"])
    assert main() == 0
    assert "Usage:" in capsys.readouterr().out
