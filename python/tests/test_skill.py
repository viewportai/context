from __future__ import annotations

import dataclasses

import pytest
from viewportai.core import SpecError

from viewportai.context import Skill, define_skill, parse_skill
from viewportai.context.skill import skill_hash

DOC = "---\nname: refunds\ndescription: Refund orders.\ntools: [issue_refund]\n---\n# Refunds\n\nBe careful.\n"


def test_parse_minimal_and_hash_ignores_location() -> None:
    a = parse_skill(DOC, file="a/refunds/SKILL.md", dir_name="refunds")
    b = parse_skill(DOC, file="b/refunds/SKILL.md", dir_name="refunds")
    assert a.skill is not None
    assert b.skill is not None
    assert a.skill.hash == b.skill.hash
    assert a.skill.location != b.skill.location
    assert a.skill.instructions == "# Refunds\n\nBe careful."
    assert a.skill.tools == ("issue_refund",)


def test_sidecar_equals_frontmatter_hash() -> None:
    plain = parse_skill(DOC).skill
    split = parse_skill(
        "---\nname: refunds\ndescription: Refund orders.\n---\n# Refunds\n\nBe careful.\n",
        sidecar_text="tools: [issue_refund]\n",
        sidecar_file="agents/viewport.yaml",
    ).skill
    assert plain is not None
    assert split is not None
    assert plain.hash == split.hash


def test_skill_is_immutable_and_compares_by_content() -> None:
    s = Skill("a", "A skill.", "Body.")
    with pytest.raises(dataclasses.FrozenInstanceError):
        s.name = "b"  # type: ignore[misc]
    with pytest.raises(dataclasses.FrozenInstanceError):
        del s.name  # type: ignore[misc]
    assert s == Skill("a", "A skill.", "Body.")
    assert s != Skill("a", "A skill.", "Other.")
    assert s != "a"
    assert hash(s) == hash(Skill("a", "A skill.", "Body."))
    assert "a" in repr(s)
    assert define_skill is Skill


def test_defaults_and_always_priority() -> None:
    assert Skill("a", "A.").priority == 50
    assert Skill("a", "A.", loading="always").priority == 90
    assert Skill("a", "A.", priority=10, loading="always").priority == 10
    s = Skill("a", "A.", resources=["scripts/x.py", "references/y.md"])
    assert s.resources == ("references/y.md", "scripts/x.py")
    assert s.scripts == ("scripts/x.py",)


def test_define_skill_validates() -> None:
    with pytest.raises(SpecError) as info:
        Skill("Bad Name", "A.")
    assert info.value.issues[0].path == "name"
    with pytest.raises(SpecError):
        Skill("ok", "A.", loading="sometimes")  # type: ignore[arg-type]


def test_to_dict_wire_shape() -> None:
    s = Skill("a", "A.", "B.", budget=10, version="1", license="MIT", compatibility="x", allowed_tools="Read")
    d = s.to_dict()
    assert d["budget"] == 10
    assert d["allowed_tools"] == "Read"
    assert d["hash"].startswith("sha256:")
    assert "location" not in d
    assert skill_hash(d) == s.hash
    assert "hash" not in s.to_dict(hashed=True)


def test_claude_code_keys_preserved_and_manual() -> None:
    r = parse_skill("---\nname: a\ndescription: A.\ndisable-model-invocation: true\nmodel: x\n---\nBody\n")
    assert r.skill is not None
    assert r.skill.loading == "manual"
    assert r.skill.extensions == {"claude_code": {"disable-model-invocation": True, "model": "x"}}


def test_lenient_and_strict_problems() -> None:
    assert parse_skill("no frontmatter").issues[0].code == "context.frontmatter_missing"
    lenient = parse_skill("---\nname: a\n---\n", strict=False)
    assert lenient.skill is None
    assert lenient.warnings
    assert not lenient.issues
    bad_name = parse_skill("---\nname: a\ndescription: A.\n---\n", dir_name="b")
    assert bad_name.issues[0].code == "context.name_mismatch"


def test_sidecar_problems() -> None:
    base = "---\nname: a\ndescription: A.\ntools: [x]\n---\n"
    conflict = parse_skill(base, sidecar_text="tools: [y]\n")
    assert [i.code for i in conflict.issues] == ["context.field_conflict"]
    not_map = parse_skill(base, sidecar_text="- a\n")
    assert not_map.issues[0].code == "context.sidecar_invalid"
    bad_yaml = parse_skill(base, sidecar_text="a: [\n")
    assert bad_yaml.issues
    empty = parse_skill(base, sidecar_text="")
    assert empty.skill is not None
