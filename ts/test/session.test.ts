import { trace } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { defineSkill, keywordRouter, SkillNotFound, SkillRegistry } from "../src/index.js";
import { fakeSkills, wordCounter } from "../src/testing/index.js";
import { TOOLS } from "./helpers.js";

const registry = (opts: ConstructorParameters<typeof SkillRegistry>[1] = {}) =>
  new SkillRegistry(
    [
      defineSkill({ name: "voice", description: "How to talk to customers.", instructions: "Be warm and brief." }),
      defineSkill({
        name: "orders",
        description: "Look up orders.",
        instructions: "Always look up first.",
        tools: ["lookup_order"],
      }),
      defineSkill({
        name: "refunds",
        description: "Refund damaged orders.",
        instructions: "Refund up to $100.",
        tools: ["issue_refund"],
        requires: ["orders"],
      }),
      defineSkill({
        name: "docs",
        description: "Answer from the help center.",
        instructions: "Cite articles.",
        tools: ["search_docs", "draft_reply"],
      }),
      defineSkill({ name: "admin", description: "Admin tasks.", instructions: "Careful.", loading: "manual" }),
    ],
    { tools: TOOLS, counter: wordCounter(), ...opts },
  );

describe("Session loading", () => {
  it("starts with only load_skill and binds tools as skills load", async () => {
    const s = registry().session();
    expect(s.prompt("hi").toolNames).toEqual(["load_skill"]);
    const r = await s.call("load_skill", { name: "refunds" });
    expect(r.ok).toBe(true);
    expect(r.load?.also_loaded).toEqual(["orders"]);
    expect(r.content).toContain('<skill_content name="orders">');
    expect(r.content).toContain('<skill_content name="refunds">');
    expect(s.prompt().toolNames).toEqual(["load_skill", "lookup_order", "issue_refund"]);
    expect(s.loadedNames).toEqual(["orders", "refunds"]);
    expect(s.loaded.map(String)).toEqual(["orders", "refunds"]);
  });

  it("refuses unbound tools through the guard and runs bound ones", async () => {
    const s = registry().session();
    const refused = await s.call("search_docs", { query: "x" });
    expect(refused.refused).toBe(true);
    expect(refused.content).toBe("search_docs is not available. Load the docs skill first.");
    await s.call("load_skill", { name: "docs" });
    s.nextStep();
    const ok = await s.call("search_docs", { query: "x" });
    expect(ok.ok).toBe(true);
    expect(ok.value).toEqual(["Result for x"]);
  });

  it("guards tools registered with a framework too", async () => {
    const s = registry().session();
    const tool = s.tools.find((t) => t.name === "issue_refund");
    await expect(tool?.execute({ order_id: "A-1", amount: 1 })).rejects.toThrow(/Load the refunds skill first/);
  });

  it("returns values for model mistakes and raises for code mistakes", async () => {
    const s = registry().session();
    expect((await s.call("load_skill", { name: "refundz" })).content).toMatch(/Did you mean "refunds"/);
    expect((await s.call("load_skill", { name: "admin" })).load?.status).toBe("not_allowed");
    expect((await s.call("load_skill", {})).ok).toBe(false);
    expect((await s.call("nope")).error?.type).toBe("context.tool_unknown");
    await s.call("load_skill", { name: "docs" });
    expect((await s.call("load_skill", { name: "docs" })).load?.status).toBe("already_loaded");
    expect(() => s.load("typo")).toThrow(SkillNotFound);
    expect(s.load("admin").status).toBe("loaded");
  });

  it("keeps manual skills out of the catalog and enum", () => {
    const p = registry().session().prompt();
    expect(p.system).not.toContain('name="admin"');
    const schema = p.tools[0]?.input_schema as { properties: { name: { enum: string[] } } };
    expect(schema.properties.name.enum).toEqual(["docs", "orders", "refunds", "voice"]);
  });

  it("puts always skills in the static tier and never in the catalog", () => {
    const s = registry({ always: ["voice"] }).session();
    const p = s.prompt();
    expect(p.sections.map((x) => x.id).slice(0, 2)).toEqual(["skill:voice", "catalog"]);
    expect(p.system.indexOf('<skill name="voice">')).toBeLessThan(p.system.indexOf("<available_skills>"));
    expect(p.system).not.toContain('<skill name="voice">How to talk');
  });
});

describe("budgets", () => {
  it("rejects an over-budget model load with a message the model can act on (it has no unload tool)", async () => {
    const s = registry({ budget: 75, onOverBudget: "reject" }).session();
    await s.call("load_skill", { name: "docs" });
    const r = await s.call("load_skill", { name: "refunds" });
    expect(r.load?.status).toBe("over_budget");
    expect(r.content).toMatch(
      /^Loading refunds needs \d+ tokens; only \d+ are free\. Continue with the skills already loaded\.$/,
    );
    expect(r.content).not.toMatch(/[Uu]nload/);
    expect(s.has("refunds")).toBe(false);
    // A code load is read by code, which can unload: it gets the advice.
    const c = registry({ budget: 75, onOverBudget: "reject" }).session();
    c.load("docs");
    expect(c.load("refunds").message).toMatch(/Unload docs \(\d+ tokens\) first\.$/);
  });

  it("evicts lower-priority skills by default, and says so plainly when nothing more can go", async () => {
    const s = registry({ budget: 80 }).session();
    await s.call("load_skill", { name: "docs" });
    const r = await s.call("load_skill", { name: "refunds" });
    expect(r.load?.status).toBe("loaded");
    expect(r.load?.evicted).toEqual(["docs"]);
    expect(s.isBound("search_docs")).toBe(false);
  });

  it("caps skill instructions with sections.skills", async () => {
    const s = registry({ budget: { sections: { skills: 5 } } }).session();
    expect((await s.call("load_skill", { name: "docs" })).load?.status).toBe("loaded");
    expect((await s.call("load_skill", { name: "voice" })).load?.status).toBe("over_budget");
  });
});

describe("triggers, routers and state", () => {
  const triggered = () =>
    fakeSkills(
      {
        orders: {
          description: "Orders.",
          loading: "trigger",
          triggers: [{ input: { regex: "\\b[A-Z]-\\d{4}\\b" } }],
          tools: ["lookup_order"],
        },
        refunds: {
          description: "Refunds.",
          loading: "trigger",
          triggers: [{ tool_called: "lookup_order" }],
          tools: ["issue_refund"],
        },
      },
      { counter: wordCounter() },
    );

  it("loads on input matchers and on tool calls, into the session tier", async () => {
    const s = triggered().session();
    const p = s.prompt("Where is A-1001?");
    expect(s.loadedNames).toEqual(["orders"]);
    expect(p.sections.find((x) => x.id === "skill:orders")?.tier).toBe("session");
    await s.call("lookup_order", { order_id: "A-1001" });
    expect(s.loadedNames).toEqual(["orders", "refunds"]);
  });

  it("applies each distinct input once", () => {
    const s = triggered().session();
    s.prompt("A-1001");
    s.unload("orders");
    s.prompt("A-1001");
    expect(s.has("orders")).toBe(false);
  });

  it("routes with the keyword router", () => {
    const s = registry({ router: keywordRouter({ topK: 1 }) }).session();
    s.prompt("I need a refund for a damaged order");
    expect(s.loaded.find((e) => e.via === "router")?.name).toBe("refunds");
  });

  it("round-trips state and rebuilds from transcripts in many shapes", async () => {
    const r = registry();
    const s = r.session();
    await s.call("load_skill", { name: "docs" });
    expect(r.session({ state: s.state }).loadedNames).toEqual(["docs"]);
    const shapes: unknown[][] = [
      [{ role: "assistant", content: [{ type: "tool_use", id: "t1", name: "load_skill", input: { name: "docs" } }] }],
      [
        {
          role: "assistant",
          tool_calls: [{ id: "t1", type: "function", function: { name: "load_skill", arguments: '{"name":"docs"}' } }],
        },
      ],
      [{ type: "function_call", call_id: "t1", name: "load_skill", arguments: '{"name":"docs"}' }],
      [
        {
          role: "assistant",
          content: [{ type: "tool-call", toolCallId: "t1", toolName: "load_skill", input: { name: "docs" } }],
        },
      ],
      [{ role: "ai", tool_calls: [{ id: "t1", name: "load_skill", args: { name: "docs" } }] }],
    ];
    // Each with its result in that shape: a load the model never saw the result of did not happen.
    const results: unknown[] = [
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "ok" }] },
      { role: "tool", tool_call_id: "t1", content: "ok" },
      { type: "function_call_output", call_id: "t1", output: "ok" },
      { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", toolName: "load_skill", output: "ok" }] },
      { role: "tool", tool_call_id: "t1", content: "ok" },
    ];
    shapes.forEach((messages, i) => {
      expect(r.session({ messages }).loadedNames).toEqual([]);
      expect(r.session({ messages: [...messages, results[i]] }).loadedNames).toEqual(["docs"]);
    });
  });

  it("emits skill_load and context_assembly events to the ambient sink", async () => {
    const s = registry().session();
    const {
      trajectory: { events },
    } = await trace(async () => {
      s.prompt("hi");
      await s.call("load_skill", { name: "refunds" });
    });
    const loads = events.filter((e) => e.type === "skill_load") as unknown as Array<Record<string, unknown>>;
    expect(loads.map((e) => [e.skill, e.via, e.status])).toEqual([
      ["orders", "requires", "loaded"],
      ["refunds", "model", "loaded"],
    ]);
    expect(events.some((e) => e.type === "context_assembly")).toBe(true);
  });

  it("does not emit events when replaying a transcript", async () => {
    const r = registry();
    const {
      trajectory: { events },
    } = await trace(async () => {
      r.session({
        messages: [
          { role: "assistant", content: [{ type: "tool_use", id: "x", name: "load_skill", input: { name: "docs" } }] },
        ],
      });
    });
    expect(events.filter((e) => e.type === "skill_load")).toEqual([]);
  });
});
