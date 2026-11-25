import { SpecError } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { defineSkill, inline, loadSkills, SkillNotFound, SkillRegistry } from "../src/index.js";
import { fakeSkills, fakeTool, skillsDir } from "../src/testing/index.js";
import { issueRefund, lookupOrder, TOOLS } from "./helpers.js";

const issues = (fn: () => unknown): string[] => {
  try {
    fn();
  } catch (e) {
    if (e instanceof SpecError) return e.issues.map((i) => i.code);
    throw e;
  }
  return [];
};

describe("loadSkills", () => {
  it("loads a folder with sidecars and resources", async () => {
    const dir = await skillsDir({
      refunds: {
        description: "Refund orders.",
        tools: ["issue_refund", "lookup_order"],
        body: "Refund carefully.",
        files: { "references/policy.md": "Policy" },
      },
      voice: { description: "Tone.", loading: "always", body: "Be kind." },
      search: { description: "Search docs.", sidecar: "tools: [search_docs, draft_reply]\n" },
    });
    const skills = await loadSkills(dir, { tools: TOOLS });
    expect(skills.names).toEqual(["refunds", "search", "voice"]);
    expect(skills.get("refunds").resources).toEqual(["references/policy.md"]);
    expect(skills.get("search").tools).toEqual(["search_docs", "draft_reply"]);
    expect(await skills.readResource("refunds", "references/policy.md")).toBe("Policy");
    await expect(skills.readResource("refunds", "../voice/SKILL.md")).rejects.toThrow(/no resource/);
  });

  it("reports every problem in one SpecError", async () => {
    const dir = await skillsDir({
      a: { description: "A.", tools: ["lookup_ordr"], requires: ["missing"] },
      b: { description: "B.", requires: ["c"] },
      c: { description: "C.", requires: ["b"] },
    });
    const err = await loadSkills(dir, { tools: [lookupOrder] }).catch((e: SpecError) => e);
    expect(err).toBeInstanceOf(SpecError);
    const codes = (err as SpecError).issues.map((i) => i.code);
    expect(codes).toEqual(
      expect.arrayContaining([
        "context.tool_missing",
        "context.skill_missing",
        "context.requires_cycle",
        "context.tool_invalid",
      ]),
    );
    expect((err as SpecError).message).toMatch(/Did you mean "lookup_order"/);
  });

  it("fails on a missing directory with a clear error", async () => {
    await expect(loadSkills("/definitely/not/here")).rejects.toThrow(/does not exist/);
  });
});

describe("SkillRegistry", () => {
  const a = defineSkill({ name: "a", description: "A.", tools: ["lookup_order"] });
  it("requires every tool to be bound or ambient", () => {
    expect(issues(() => new SkillRegistry([a], { tools: [lookupOrder, issueRefund] }))).toContain(
      "context.tool_invalid",
    );
    expect(new SkillRegistry([a], { tools: [lookupOrder, issueRefund], unbound: "ambient" }).ambient).toEqual([
      "issue_refund",
    ]);
  });
  it("rejects record keys that differ from tool names", () => {
    expect(issues(() => new SkillRegistry([a], { tools: { lookupOrder } }))).toContain("context.tool_invalid");
    expect(new SkillRegistry([a], { tools: { lookup_order: lookupOrder } }).tools.has("lookup_order")).toBe(true);
  });
  it("detects duplicates across sources unless last_wins", async () => {
    const one = inline([defineSkill({ name: "a", description: "one" })], "one");
    const two = inline([defineSkill({ name: "a", description: "two" })], "two");
    await expect(loadSkills([one, two])).rejects.toThrow(/defined twice/);
    expect((await loadSkills([one, two], { onConflict: "last_wins" })).get("a").description).toBe("two");
  });
  it("enforces per-skill budgets with the registry counter", () => {
    const big = defineSkill({ name: "big", description: "x", instructions: "word ".repeat(100), budget: 10 });
    expect(issues(() => new SkillRegistry([big]))).toContain("context.skill_over_budget");
  });
  it("throws SkillNotFound with a suggestion", () => {
    const r = new SkillRegistry([a], { tools: [lookupOrder] });
    expect(() => r.get("aa")).toThrow(SkillNotFound);
  });
  it("orders requires closures deps first", () => {
    const r = new SkillRegistry([
      defineSkill({ name: "x", description: "x", requires: ["y", "z"] }),
      defineSkill({ name: "y", description: "y", requires: ["z"] }),
      defineSkill({ name: "z", description: "z" }),
    ]);
    expect(r.closure("x")).toEqual(["z", "y", "x"]);
  });
  it("configure derives new defaults without copying skills", () => {
    const r = new SkillRegistry([a], { tools: [lookupOrder] });
    const small = r.configure({ budget: 100 });
    expect(small.options.budget).toEqual({ input_tokens: 100 });
    expect(r.options.budget).toBeUndefined();
    expect(small.get("a")).toBe(r.get("a"));
    expect(small.digest).toBe(r.digest);
  });
});

describe("SkillRegistry.extend (per-tenant registries)", () => {
  const pack = () =>
    fakeSkills(
      {
        voice: { description: "Voice.", body: "Be brief.", loading: "always" },
        refunds: { description: "Refunds.", tools: ["issue_refund"], requires: ["voice"], body: "Pack refunds." },
      },
      { tools: [fakeTool("issue_refund")], budget: 4_000 },
    );

  it("adds tenant skills and tools on top of the pack, sharing the pack's skill values and defaults", () => {
    const base = pack();
    const acme = base.extend(
      {
        skills: [
          {
            name: "crm",
            description: "CRM.",
            instructions: "Use the CRM.",
            tools: ["crm_lookup"],
            requires: ["refunds"],
          },
        ],
        tools: [fakeTool("crm_lookup")],
      },
      { allow: ["refunds", "crm"] },
    );
    expect(acme.names).toEqual(["crm", "refunds", "voice"]);
    expect(acme.get("refunds")).toBe(base.get("refunds"));
    expect(acme.options.budget).toEqual(base.options.budget);
    expect(acme.options.allow).toEqual(["refunds", "crm"]);
    expect(base.names).toEqual(["refunds", "voice"]);
    expect(acme.ownersOf("crm_lookup")).toEqual(["crm"]);
  });

  it("refuses a name clash unless last_wins, which lets a tenant replace a pack skill", () => {
    const tenantRefunds = {
      name: "refunds",
      description: "Acme refunds.",
      instructions: "Acme rules.",
      tools: ["issue_refund"],
    };
    expect(() => pack().extend({ skills: [tenantRefunds] })).toThrow(/defined twice/);
    const acme = pack().extend({ skills: [tenantRefunds] }, { onConflict: "last_wins" });
    expect(acme.get("refunds").instructions).toBe("Acme rules.");
  });

  it("validates the combined set: a tenant skill binding a missing tool is an error", () => {
    expect(() =>
      pack().extend({ skills: [{ name: "x", description: "X.", instructions: "", tools: ["nope"] }] }),
    ).toThrow(/nope/);
  });

  it("sessions of an extended registry bind tenant tools on load", async () => {
    const acme = pack().extend({
      skills: [{ name: "crm", description: "CRM.", instructions: "Use the CRM.", tools: ["crm_lookup"] }],
      tools: [fakeTool("crm_lookup")],
    });
    const s = acme.session();
    expect((await s.call("crm_lookup", {})).refused).toBe(true);
    await s.call("load_skill", { name: "crm" });
    s.nextStep();
    expect((await s.call("crm_lookup", {})).ok).toBe(true);
  });

  it("layers maps: tools, owners and sizes are the union; a replaced skill's tools change owners", () => {
    const base = pack();
    const acme = base.extend(
      {
        skills: [{ name: "refunds", description: "Acme.", instructions: "Acme.", tools: ["crm"] }],
        tools: [fakeTool("crm"), fakeTool("issue_refund_v2")],
      },
      { onConflict: "last_wins", ambient: ["issue_refund", "issue_refund_v2"] },
    );
    expect([...acme.tools.keys()].sort()).toEqual(["crm", "issue_refund", "issue_refund_v2"]);
    expect(acme.tools.size).toBe(3);
    expect(acme.ownersOf("issue_refund")).toEqual([]);
    expect(acme.ownersOf("crm")).toEqual(["refunds"]);
    expect(acme.ambient).toEqual(["issue_refund", "issue_refund_v2"]);
    expect(base.ownersOf("issue_refund")).toEqual(["refunds"]);
  });

  it("a replaced skill leaving a pack tool unbound is an error unless it is ambient", () => {
    expect(() =>
      pack().extend(
        { skills: [{ name: "refunds", description: "Acme.", instructions: "Acme." }] },
        { onConflict: "last_wins" },
      ),
    ).toThrow(/issue_refund" is not bound/);
  });

  it("extends an extended registry and detects cycles through tenant skills", () => {
    const one = pack().extend({ skills: [{ name: "a", description: "A.", instructions: "", requires: ["refunds"] }] });
    const two = one.extend({ skills: [{ name: "b", description: "B.", instructions: "", requires: ["a"] }] });
    expect(two.names).toEqual(["a", "b", "refunds", "voice"]);
    expect(two.closure("b")).toEqual(["voice", "refunds", "a", "b"]);
    expect(() =>
      one.extend(
        { skills: [{ name: "voice", description: "V.", instructions: "", requires: ["a"] }] },
        { onConflict: "last_wins" },
      ),
    ).toThrow(/cycle/);
  });

  it("checks a tenant skill's own instruction budget", () => {
    expect(() =>
      pack().extend({ skills: [{ name: "long", description: "L.", instructions: "word ".repeat(400), budget: 10 }] }),
    ).toThrow(/over its budget/);
  });
});

describe("reserved tool names", () => {
  it("rejects a registry tool named like a built-in, including a renamed load tool", () => {
    expect(() =>
      fakeSkills({ a: { description: "A.", tools: ["load_skill"] } }, { tools: [fakeTool("load_skill")] }),
    ).toThrow(/reserved/);
    const ok = fakeSkills(
      { a: { description: "A.", tools: ["activate_skill"] } },
      { tools: [fakeTool("activate_skill")] },
    );
    expect(() => ok.configure({ toolName: "activate_skill" })).toThrow(/reserved/);
  });
});
