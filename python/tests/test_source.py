from __future__ import annotations

import os
from typing import TYPE_CHECKING

import pytest

from viewportai.context import ContextError, RawSkill, Skill, from_dir, inline, load_skills
from viewportai.context.source import MAX_DIRS
from viewportai.context.testing import skills_dir

if TYPE_CHECKING:
    from pathlib import Path


def test_from_dir_reads_skills_resources_and_sidecar(tmp_path: Path) -> None:
    root = skills_dir(
        {
            "a": {
                "description": "A skill.",
                "body": "Body.",
                "sidecar": "priority: 70\n",
                "files": {"references/x.md": "x", "scripts/run.py": "print()", ".hidden": "h"},
            },
            "b": {"description": "B skill."},
        },
        tmp_path,
    )
    (root / ".dot").mkdir()
    (root / "node_modules").mkdir()
    raw = from_dir(root).read()
    assert [r.dir_name for r in raw if isinstance(r, RawSkill)] == ["a", "b"]
    a = raw[0]
    assert isinstance(a, RawSkill)
    assert a.resources == ("references/x.md", "scripts/run.py")
    assert a.sidecar_text == "priority: 70\n"
    registry = load_skills(root, config=False, env={})
    assert registry.get("a").priority == 70
    assert registry.get("a").scripts == ("scripts/run.py",)


def test_missing_directory(tmp_path: Path) -> None:
    with pytest.raises(ContextError) as info:
        from_dir(tmp_path / "nope").read()
    assert info.value.code == "context.source_missing"
    assert from_dir(tmp_path / "nope", optional=True).read() == []


def test_recursive_scan(tmp_path: Path) -> None:
    skills_dir({"deep": {"description": "Deep."}}, tmp_path / "group")
    assert from_dir(tmp_path).read() == []
    found = from_dir(tmp_path, recursive=True).read()
    assert len(found) == 1


def test_a_root_with_a_skill_md_is_refused_not_read_as_empty(tmp_path: Path) -> None:
    (tmp_path / "SKILL.md").write_text("---\nname: x\ndescription: X.\n---\n")
    with pytest.raises(ContextError) as info:
        from_dir(tmp_path).read()
    assert info.value.code == "context.source_is_skill"


def test_symlink_outside_root_is_refused(tmp_path: Path) -> None:
    outside = tmp_path / "outside.md"
    outside.write_text("---\nname: s\ndescription: S.\n---\n")
    root = tmp_path / "root"
    (root / "s").mkdir(parents=True)
    os.symlink(outside, root / "s" / "SKILL.md")
    with pytest.raises(ContextError) as info:
        from_dir(root).read()
    assert info.value.code == "context.symlink_outside_root"


def test_symlinked_resources(tmp_path: Path) -> None:
    root = skills_dir({"s": {"description": "S.", "files": {"references/real.md": "real"}}}, tmp_path / "root")
    outside = tmp_path / "secret.txt"
    outside.write_text("secret")
    os.symlink(outside, root / "s" / "references" / "leak.md")
    os.symlink(root / "s" / "references" / "real.md", root / "s" / "references" / "alias.md")
    raw = from_dir(root).read()
    assert isinstance(raw[0], RawSkill)
    assert raw[0].resources == ("references/alias.md", "references/real.md")


def test_too_large_skill_and_too_many_dirs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = skills_dir({"big": {"description": "Big.", "body": "x" * (1024 * 1024 + 1)}}, tmp_path / "r1")
    with pytest.raises(ContextError) as info:
        from_dir(root).read()
    assert info.value.code == "context.skill_too_large"
    many = tmp_path / "r2"
    for i in range(3):
        (many / f"d{i}").mkdir(parents=True)
    monkeypatch.setattr("viewportai.context.source.MAX_DIRS", 2)
    with pytest.raises(ContextError) as info2:
        from_dir(many, recursive=True).read()
    assert info2.value.code == "context.source_too_large"
    assert MAX_DIRS == 2000


def test_read_resource_confinement(tmp_path: Path) -> None:
    root = skills_dir(
        {"s": {"description": "S.", "files": {"references/a.md": "alpha", "big.bin": "x" * 2_000_000}}}, tmp_path
    )
    registry = load_skills(root, config=False, env={})
    assert registry.read_resource("s", "references/a.md") == "alpha"
    with pytest.raises(ContextError) as unknown:
        registry.read_resource("s", "../x")
    assert unknown.value.code == "context.resource_unknown"
    with pytest.raises(ContextError) as big:
        registry.read_resource("s", "big.bin")
    assert big.value.code == "context.resource_too_large"
    outside = tmp_path / "outside.txt"
    outside.write_text("o")
    os.symlink(outside, root / "s" / "leak.txt")
    registry2 = load_skills(root, config=False, env={})
    with pytest.raises(ContextError):
        registry2.read_resource("s", "leak.txt")
    source = from_dir(root)
    with pytest.raises(ContextError) as nodir:
        source.read_resource(Skill("x", "X."), "a")
    assert nodir.value.code == "context.resource_unavailable"
    skill = registry.get("s")
    os.symlink(root / "s" / "references", root / "s" / "dirlink")
    with pytest.raises(ContextError):
        source.read_resource(skill, "dirlink")


def test_inline_source_has_no_resources() -> None:
    registry = load_skills(inline([Skill("a", "A.", resources=["x.md"])]), config=False, env={})
    with pytest.raises(ContextError) as info:
        registry.read_resource("a", "x.md")
    assert info.value.code == "context.resource_unavailable"
