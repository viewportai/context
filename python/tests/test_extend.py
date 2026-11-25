from __future__ import annotations

from typing import TYPE_CHECKING, Any

import pytest
from viewportai.core import SpecError

from viewportai.context.registry import _Layered  # pyright: ignore[reportPrivateUsage]
from viewportai.context.testing import fake_skills, fake_tool, word_counter

if TYPE_CHECKING:
    from viewportai.context import SkillRegistry


def pack() -> SkillRegistry:
    return fake_skills(
        {
            "voice": {"description": "Voice.", "body": "Be brief.", "loading": "always"},
            "refunds": {
                "description": "Refunds.",
                "tools": ["issue_refund"],
                "requires": ["voice"],
                "body": "Pack refunds.",
            },
        },
        tools=[fake_tool("issue_refund")],
        budget=4_000,
    )


def skill(name: str, **kw: Any) -> dict[str, Any]:
    return {"name": name, "description": f"{name}.", "instructions": "", **kw}


def test_adds_tenant_skills_and_tools_sharing_the_pack() -> None:
    base = pack()
    acme = base.extend(
        skills=[skill("crm", instructions="Use the CRM.", tools=["crm_lookup"], requires=["refunds"])],
        tools=[fake_tool("crm_lookup")],
        allow=["refunds", "crm"],
    )
    assert acme.names == ["crm", "refunds", "voice"]
    assert acme.get("refunds") is base.get("refunds")
    assert acme.options.budget == base.options.budget
    assert acme.options.allow == ("refunds", "crm")
    assert base.names == ["refunds", "voice"]
    assert acme.owners_of("crm_lookup") == ["crm"]
    assert acme.owners_of("issue_refund") == ["refunds"]
    assert acme.tools["issue_refund"] is base.tools["issue_refund"]


def test_name_clash_needs_last_wins() -> None:
    mine = skill("refunds", instructions="Acme rules.", tools=["issue_refund"])
    with pytest.raises(SpecError, match="defined twice"):
        pack().extend(skills=[mine])
    with pytest.raises(SpecError, match="defined twice"):
        pack().extend(skills=[skill("a"), skill("a")])
    acme = pack().extend(skills=[mine], on_conflict="last_wins")
    assert acme.get("refunds").instructions == "Acme rules."


def test_validates_what_is_new() -> None:
    with pytest.raises(SpecError, match="nope"):
        pack().extend(skills=[skill("x", tools=["nope"])])
    with pytest.raises(SpecError, match="ghost"):
        pack().extend(skills=[skill("x", requires=["ghost"])])
    with pytest.raises(SpecError):
        pack().extend(skills=[skill("BAD NAME")])
    with pytest.raises(SpecError, match="passed twice"):
        pack().extend(tools=[fake_tool("issue_refund")])
    with pytest.raises(SpecError, match="not a tool"):
        pack().extend(ambient=["ghost"])
    with pytest.raises(SpecError, match="not bound"):
        pack().extend(tools=[fake_tool("loose")])
    with pytest.raises(SpecError):
        pack().extend(always=["ghost"])


async def test_sessions_bind_tenant_tools_on_load() -> None:
    acme = pack().extend(
        skills=[skill("crm", instructions="Use the CRM.", tools=["crm_lookup"])], tools=[fake_tool("crm_lookup")]
    )
    s = acme.session()
    assert (await s.call("crm_lookup")).refused is True
    await s.call("load_skill", name="crm")
    assert (await s.call("crm_lookup")).refused is True  # the same model step: the instructions are not read yet
    s.next_step()
    assert (await s.call("crm_lookup")).ok is True


def test_layered_maps_and_replaced_skill_owners() -> None:
    base = pack()
    acme = base.extend(
        skills=[skill("refunds", instructions="Acme.", tools=["crm"])],
        tools=[fake_tool("crm"), fake_tool("issue_refund_v2")],
        on_conflict="last_wins",
        ambient=["issue_refund", "issue_refund_v2"],
    )
    assert sorted(acme.tools) == ["crm", "issue_refund", "issue_refund_v2"]
    assert len(acme.tools) == 3
    assert acme.owners_of("issue_refund") == []
    assert acme.owners_of("crm") == ["refunds"]
    assert acme.ambient == ["issue_refund", "issue_refund_v2"]
    assert base.owners_of("issue_refund") == ["refunds"]
    layered = _Layered({"a": 1, "b": 2}, {"b": 3, "c": 4})
    assert list(layered) == ["a", "b", "c"]
    assert layered["b"] == 3
    assert len(layered) == 3
    assert "c" in layered
    assert "z" not in layered
    assert dict(layered) == {"a": 1, "b": 3, "c": 4}


def test_replaced_skill_leaving_a_pack_tool_unbound() -> None:
    with pytest.raises(SpecError, match='issue_refund" is not bound'):
        pack().extend(skills=[skill("refunds")], on_conflict="last_wins")


def test_extending_an_extension_and_cycles() -> None:
    one = pack().extend(skills=[skill("a", requires=["refunds"])])
    two = one.extend(skills=[skill("b", requires=["a"])])
    assert two.names == ["a", "b", "refunds", "voice"]
    assert two.closure("b") == ["voice", "refunds", "a", "b"]
    with pytest.raises(SpecError, match="cycle"):
        one.extend(skills=[skill("voice", requires=["a"])], on_conflict="last_wins")


def test_a_tenant_skills_own_budget_and_no_op_extend() -> None:
    with pytest.raises(SpecError, match="over its budget"):
        pack().extend(skills=[skill("long", instructions="word " * 400, budget=10)], counter=word_counter())
    base = pack()
    same = base.extend()
    assert same.names == base.names
    assert same.get("voice") is base.get("voice")
    assert same.digest == base.digest
    assert base.extend(skills=[pack().get("voice")], on_conflict="last_wins").names == base.names


def test_tool_token_counts_are_shared_across_tenants() -> None:
    base = pack()
    counter = base.options.counter
    n = base.tool_tokens("issue_refund")
    acme = base.extend(skills=[skill("crm", tools=["crm_lookup"])], tools=[fake_tool("crm_lookup")])
    assert acme.options.counter is counter
    assert acme.tool_tokens("issue_refund") == n

    class Slots:  # cannot be weakly referenced: counted every time, never cached
        __slots__ = ()
        name = "slots"

        def count(self, text: str) -> int:
            return len(text)

    assert base.tool_tokens("issue_refund", Slots()) > 0
