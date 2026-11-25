import { Agent, run, tool } from "@openai/agents";
import { trace } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineSkill, type Session, SkillRegistry } from "../../src/index.js";
import { coreTools, scriptedModel, withSkills } from "../../src/openai-agents/index.js";
import { call, load, say, script } from "../../src/testing/index.js";
import { REFUND_TOOLS, support } from "./fixtures.js";

const refundScript = () =>
  script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refund on its way."));
const outputs = (items: readonly unknown[]) =>
  items
    .filter(
      (i): i is { type: string; output: unknown; name?: string } =>
        (i as { type?: string }).type === "function_call_result",
    )
    .map((i) => {
      const o = i.output as { type?: string; text?: string } | string;
      return typeof o === "object" && o?.type === "text" ? o.text : o;
    });

describe("openai-agents: withSkills", () => {
  it("enables a skill's tools only after load_skill", async () => {
    const skills = support();
    const model = scriptedModel(refundScript());
    const agent = withSkills(skills, new Agent({ name: "support", instructions: "Base.", model }));
    const session = skills.session();
    const result = await run(agent, "My order A-1001 arrived damaged.", { context: session });
    expect(model.toolNames[0]).toEqual(["load_skill"]);
    expect(model.toolNames[1]).toEqual(REFUND_TOOLS);
    expect(model.requests[0]?.systemInstructions?.startsWith("Base.\n\n")).toBe(true);
    expect(model.requests[0]?.systemInstructions).toContain("<available_skills>");
    expect(result.finalOutput).toBe("Refund on its way.");
    expect(session.loadedNames).toEqual(["refunds"]);
  });

  it("refuses an unbound call through the guard and never runs the tool", async () => {
    let ran = false;
    const skills = support();
    const original = skills.tools.get("issue_refund");
    if (original) {
      const exec = original.execute;
      (original as { execute: typeof exec }).execute = async (a, c) => {
        ran = true;
        return exec(a, c);
      };
    }
    const model = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry.")));
    const agent = withSkills(skills, new Agent({ name: "support", model }));
    // Visibility: the runner itself rejects a call to a tool it did not enable (ModelBehaviorError).
    await expect(run(agent, "Refund A-1001", { context: skills.session() })).rejects.toThrow(
      /Tool issue_refund not found/,
    );
    expect(ran).toBe(false);
    // Execution: the declared tool refuses on its own when invoked while unbound (a runner that skips isEnabled).
    const t = agent.tools.find((x) => x.name === "issue_refund");
    const session = skills.session();
    const { RunContext } = await import("@openai/agents");
    const out = await (t as { invoke: (rc: unknown, input: string) => Promise<unknown> }).invoke(
      new RunContext(session),
      JSON.stringify({ order_id: "A-1001", amount: 5 }),
    );
    expect(out).toBe("issue_refund is not available. Load the refunds skill first.");
    expect(ran).toBe(false);
  });

  it("emits skill_load into a core trace() scope", async () => {
    const skills = support();
    const agent = withSkills(skills, new Agent({ name: "support", model: scriptedModel(refundScript()) }));
    const { events } = await trace(() => run(agent, "Refund A-1001", { context: skills.session() }));
    expect(events.find((e) => e.type === "skill_load")).toMatchObject({ skill: "refunds", via: "model" });
    expect(events.filter((e) => e.type === "tool_call").map((e) => e.tool_name)).toEqual([
      "load_skill",
      "lookup_order",
    ]);
  });

  it("keeps the agent's own tools, composes function instructions, and never mutates the agent", async () => {
    const ping = tool({ name: "ping", description: "Ping.", parameters: z.object({}), execute: async () => "pong" });
    const model = scriptedModel(script(call("ping"), load("refunds"), say("ok")));
    const base = new Agent({ name: "support", model, tools: [ping], instructions: () => "Dynamic." });
    const skills = support();
    const agent = withSkills(skills, base);
    await run(agent, "hi", { context: skills.session() });
    expect(base.tools.map((t) => t.name)).toEqual(["ping"]);
    expect(model.toolNames[0]).toEqual(["ping", "load_skill"]);
    expect(model.toolNames[2]).toEqual(["ping", ...REFUND_TOOLS]);
    expect(model.requests[0]?.systemInstructions?.startsWith("Dynamic.")).toBe(true);
  });

  it("finds the session through sessionFrom and keeps conversations apart", async () => {
    const skills = support();
    const agent = withSkills(
      skills,
      new Agent<{ skills: Session }>({ name: "support", model: scriptedModel(refundScript()) }),
      {
        sessionFrom: (ctx: { skills: Session }) => ctx.skills,
      },
    );
    const a = { skills: skills.session() };
    const b = { skills: skills.session() };
    await run(agent, "Refund A-1001", { context: a });
    expect(a.skills.loadedNames).toEqual(["refunds"]);
    expect(b.skills.loadedNames).toEqual([]);
  });

  it("explains a missing session", async () => {
    const skills = support();
    const agent = withSkills(skills, new Agent({ name: "support", model: scriptedModel(refundScript()) }));
    await expect(run(agent, "hi")).rejects.toThrow(/context: skills.session\(\)/);
  });

  it("rejects a tool that is both on the agent and in the registry", () => {
    const dup = tool({ name: "lookup_order", description: "x", parameters: z.object({}), execute: async () => "" });
    expect(() => withSkills(support(), new Agent({ name: "a", tools: [dup] }))).toThrow(/Pass it once/);
  });

  it("binds native SDK tools converted with coreTools, keeping their definition", async () => {
    const seen: unknown[] = [];
    const lookup = tool({
      name: "lookup_order",
      description: "Look up an order.",
      parameters: z.object({ order_id: z.string() }),
      execute: async ({ order_id }, rc) => {
        seen.push(rc?.context);
        return `order ${order_id}`;
      },
    });
    const skills = new SkillRegistry(
      [defineSkill({ name: "orders", description: "Orders.", instructions: "Be exact.", tools: ["lookup_order"] })],
      { tools: coreTools([lookup]) },
    );
    const model = scriptedModel(script(load("orders"), call("lookup_order", { order_id: "A-1" }), say("ok")));
    const agent = withSkills(skills, new Agent({ name: "a", model }));
    const session = skills.session();
    const result = await run(agent, "where is A-1", { context: session });
    expect(outputs(result.newItems.map((i) => i.rawItem))).toContain("order A-1");
    expect(seen).toEqual([session]);
    const declared = agent.tools.find((t) => t.name === "lookup_order") as { strict?: boolean };
    expect(declared.strict).toBe(true);
  });
});
