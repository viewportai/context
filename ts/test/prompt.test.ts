import { describe, expect, it } from "vitest";
import { ContextBudgetExceeded, defineSkill, renderAnthropic, renderOpenAI, SkillRegistry } from "../src/index.js";
import { call, contextMatchers, fakeSkills, load, say, script, wordCounter } from "../src/testing/index.js";
import { TOOLS } from "./helpers.js";

expect.extend(contextMatchers);

const reg = (opts: ConstructorParameters<typeof SkillRegistry>[1] = {}) =>
  new SkillRegistry(
    [
      defineSkill({
        name: "orders",
        description: "Look up orders. Use for order status.",
        instructions: "Look up first.",
        tools: ["lookup_order"],
      }),
      defineSkill({
        name: "refunds",
        description: "Refund damaged orders. Use for money back.",
        instructions: "Refund up to $100.",
        tools: ["issue_refund"],
        priority: 80,
      }),
      defineSkill({
        name: "docs",
        description: "Answer from the help center. Use for how-to questions.",
        instructions: "Cite articles.",
        tools: ["search_docs", "draft_reply"],
      }),
    ],
    { tools: TOOLS, counter: wordCounter(), instructions: "You are a support agent.", ...opts },
  );

describe("prompt", () => {
  it("is deterministic and orders tiers static, session, turn", () => {
    const s = reg().session();
    s.load("orders");
    const a = s.prompt("hi", { extra: { date: "2026-11-25" } });
    const b = s.prompt("hi", { extra: { date: "2026-11-25" } });
    expect(a.system).toBe(b.system);
    expect(a.sections.map((x) => `${x.tier}:${x.id}`)).toEqual([
      "static:instructions",
      "static:catalog",
      "session:skill:orders",
      "turn:date",
      "request:input",
      "request:tools",
    ]);
    expect(a.breakpoints).toEqual(["catalog", "skill:orders"]);
    expect(a.system.endsWith("2026-11-25")).toBe(true);
  });

  it("keeps the prefix when the model loads skills, and when code appends one", async () => {
    const s = reg().session();
    const before = s.prompt("hi");
    await s.call("load_skill", { name: "refunds" });
    expect(s.prompt()).toSharePrefixWith(before);
    s.load("orders");
    expect(s.prompt()).toSharePrefixWith(before);
  });

  it("detects a changed static tier", () => {
    const a = reg().session().prompt();
    const b = reg({ instructions: "Different." }).session().prompt();
    expect(a.sharesPrefixWith(b)).toBe(false);
  });

  it("counts transcript-loaded skills without rendering them", async () => {
    const s = reg().session();
    await s.call("load_skill", { name: "docs" });
    const p = s.prompt();
    expect(p.sections.find((x) => x.id === "skill:docs")?.tier).toBe("transcript");
    expect(p.system).not.toContain("Cite articles.");
    const withMessages = s.prompt(undefined, { messages: [{ role: "user", content: "hi" }] });
    expect(withMessages.sections.some((x) => x.id === "skill:docs")).toBe(false);
    expect(withMessages.budget.scope).toBe("request");
  });

  it("degrades the catalog under a catalog cap, lowest priority first", () => {
    const p = reg({ budget: { sections: { catalog: 44 } } })
      .session()
      .prompt();
    expect(p.dropped[0]?.id).toBe("catalog:docs");
    expect(p.system).toContain('<skill name="refunds">Refund damaged orders. Use for money back.</skill>');
    expect(p.budget.sections.catalog?.ok).toBe(true);
  });

  it("truncates extras before reporting over budget, and throws on request", () => {
    const s = reg({ budget: 150 }).session();
    const long = Array.from({ length: 40 }, (_, i) => `Paragraph ${i} with some words in it.`).join("\n\n");
    const p = s.prompt("hi", { extra: [{ id: "docs", text: long }] });
    expect(p.dropped.some((d) => d.id === "docs" && d.action === "truncated")).toBe(true);
    expect(p.system).toMatch(/\[truncated \d+ tokens\]/);
    const tight = reg({ budget: 5 }).session().prompt();
    expect(tight.budget.ok).toBe(false);
    expect(String(tight.budget)).toMatch(/\/ 5 tokens \(over\)/);
    expect(() => tight.throwIfOverBudget()).toThrow(ContextBudgetExceeded);
  });

  it("switches to search mode above catalogLimit", async () => {
    const s = reg({ catalogLimit: 2 }).session();
    const p = s.prompt();
    expect(p.toolNames).toEqual(["load_skill", "search_skills"]);
    expect(p.system).toContain("3 skills are available");
    expect((await s.call("search_skills", { query: "refund money" })).content).toMatch(/^refunds:/);
    expect((await s.call("load_skill", { name: "refunds" })).ok).toBe(true);
  });

  it("can put the catalog in the tool description", () => {
    const p = reg({ catalog: "tool" }).session().prompt();
    expect(p.system).not.toContain("<available_skills>");
    expect(p.tools[0]?.description).toContain("<available_skills>");
  });
});

describe("renderers", () => {
  it("anthropic deferred: tools array never changes when the model loads skills", async () => {
    const s = reg().session();
    const before = renderAnthropic(s.prompt("hi"));
    expect(before.tools.map((t) => [t.name, t.defer_loading ?? false])).toEqual([
      ["load_skill", false],
      ["draft_reply", true],
      ["issue_refund", true],
      ["lookup_order", true],
      ["search_docs", true],
    ]);
    expect(before.system[0]?.cache_control).toEqual({ type: "ephemeral" });
    await s.call("load_skill", { name: "refunds" });
    expect(renderAnthropic(s.prompt()).tools).toEqual(before.tools);
  });

  it("anthropic bound mode lists only callable tools", async () => {
    const s = reg({ expose: "bound" }).session();
    await s.call("load_skill", { name: "orders" });
    expect(renderAnthropic(s.prompt()).tools.map((t) => t.name)).toEqual(["load_skill", "lookup_order"]);
  });

  it("openai allowed mode keeps tools stable and restricts with allowed_tools", async () => {
    const s = reg({ expose: "allowed" }).session();
    const before = renderOpenAI(s.prompt()) as { tools: unknown[] };
    await s.call("load_skill", { name: "orders" });
    const r = renderOpenAI(s.prompt()) as {
      tools: Array<{ name: string }>;
      tool_choice: { tools: Array<{ name: string }> };
    };
    expect(r.tools.map((t) => t.name)).toEqual([
      "load_skill",
      "draft_reply",
      "issue_refund",
      "lookup_order",
      "search_docs",
    ]);
    expect(r.tools).toEqual(before.tools); // the declared array never changes as skills load
    expect(r.tool_choice.tools.map((t) => t.name)).toEqual(["load_skill", "lookup_order"]);
  });

  it("counts cache invalidations per provider over a scripted run", async () => {
    const run = await script(
      load("orders"),
      call("lookup_order", { order_id: "A-1" }),
      load("refunds"),
      say("Done"),
    ).run(reg().session());
    expect(run).toInvalidateCacheAtMost(0);
    expect(run).toInvalidateCacheAtMost(0, "anthropic");
    expect(run.cacheInvalidationsFor("openai")).toBe(2);
    expect(run.session).toHaveLoaded("refunds", { tools: ["issue_refund"] });
  });
});

describe("fakes", () => {
  it("fakeSkills fills in missing tools", async () => {
    const s = fakeSkills({ a: { description: "A.", tools: ["t"] } }).session();
    await s.call("load_skill", { name: "a" });
    s.nextStep();
    expect((await s.call("t", { x: 1 })).value).toEqual({ tool: "t", args: { x: 1 } });
  });
});
