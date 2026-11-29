import { Agent, run, tool } from "@openai/agents";
import { trace } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineSkill, type Session, SkillRegistry } from "../../src/index.js";
import { coreTools, runOptions, scriptedModel, withSkills } from "../../src/openai-agents/index.js";
import { call, load, say, script } from "../../src/testing/index.js";
import { REFUND_TOOLS, spiedSupport, support } from "./fixtures.js";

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
    const { registry: skills, runs } = spiedSupport();
    const model = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry.")));
    const agent = withSkills(skills, new Agent({ name: "support", model }));
    // Visibility: the runner itself rejects a call to a tool it did not enable (ModelBehaviorError).
    await expect(run(agent, "Refund A-1001", { context: skills.session() })).rejects.toThrow(
      /Tool issue_refund not found/,
    );
    expect(runs.count).toBe(0);
    // With runOptions the model reads Context's refusal and the run continues.
    const model2 = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry.")));
    const agent2 = withSkills(skills, new Agent({ name: "support", model: model2 }));
    const ok = await run(agent2, "Refund A-1001", { context: skills.session(), ...runOptions(skills) });
    expect(ok.finalOutput).toBe("Sorry.");
    expect(outputs(ok.newItems.map((i) => i.rawItem))).toContain(
      "issue_refund is not available. Load the refunds skill first.",
    );
    expect(runs.count).toBe(0);
    // Execution: the declared tool refuses on its own when invoked while unbound (a runner that skips isEnabled).
    const t = agent.tools.find((x) => x.name === "issue_refund");
    const session = skills.session();
    const { RunContext } = await import("@openai/agents");
    const out = await (t as { invoke: (rc: unknown, input: string) => Promise<unknown> }).invoke(
      new RunContext(session),
      JSON.stringify({ order_id: "A-1001", amount: 5 }),
    );
    expect(out).toBe("issue_refund is not available. Load the refunds skill first.");
    expect(runs.count).toBe(0);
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

  it("rebuilds a session from the run's history items, and composes a user's tool error formatter", async () => {
    const skills = support();
    const agent = withSkills(skills, new Agent({ name: "support", model: scriptedModel(refundScript()) }));
    const result = await run(agent, "Refund A-1001", { context: skills.session() });
    expect(skills.session({ messages: result.history }).loadedNames).toEqual(["refunds"]);
    const opts = runOptions(skills, { toolErrorFormatter: ({ kind }) => `mine: ${kind}` });
    const common = { toolType: "function" as const, callId: "c", defaultMessage: "d" };
    expect(opts.toolErrorFormatter({ ...common, kind: "tool_not_found", toolName: "issue_refund" })).toMatch(
      /Load the refunds skill/,
    );
    expect(opts.toolErrorFormatter({ ...common, kind: "tool_not_found", toolName: "other" })).toBe(
      "mine: tool_not_found",
    );
  });
});

describe("runOptions and the grant", () => {
  it("refuses with loadable skills only, and answers a hidden tool like an unknown one", async () => {
    const { fakeSkills, fakeTool } = await import("../../src/testing/index.js");
    const reg = fakeSkills(
      {
        public: { description: "Public.", tools: ["pub_tool"] },
        ops: { description: "Ops.", tools: ["export_all"], loading: "manual" },
        admin: { description: "Admin.", tools: ["admin_wipe"] },
      },
      { tools: ["pub_tool", "export_all", "admin_wipe"].map((n) => fakeTool(n)), allow: ["public", "ops"] },
    );
    const format = (session: unknown, toolName: string) =>
      runOptions(session as never).toolErrorFormatter({
        kind: "tool_not_found",
        toolName,
        defaultMessage: "SDK: not found",
      });
    const s = reg.session();
    expect(format(s, "pub_tool")).toBe("pub_tool is not available. Load the public skill first.");
    expect(format(s, "export_all")).toBe("export_all cannot be used in this session.");
    expect(format(s, "admin_wipe")).toBe("SDK: not found");
    expect(format(s, "zzz")).toBe("SDK: not found");
    expect(format(reg.session({ allow: ["ops"] }), "pub_tool")).toBe("SDK: not found");
    expect(format(reg, "admin_wipe")).toBe("SDK: not found");
  });
});
