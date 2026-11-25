import { SpecError } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { defineSkill, inline, loadSkills, SkillNotFound, SkillRegistry } from "../src/index.js";
import { skillsDir } from "../src/testing/index.js";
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
