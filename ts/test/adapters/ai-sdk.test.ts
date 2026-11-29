import { createAnthropic } from "@ai-sdk/anthropic";
import { trace } from "@viewportai/core";
import { generateText, isStepCount, streamText, ToolLoopAgent, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { coreTools, scriptedModel, withSkills } from "../../src/ai-sdk/index.js";
import { defineSkill, keywordRouter, SkillRegistry } from "../../src/index.js";
import { call, load, say, script } from "../../src/testing/index.js";
import { TOOLS } from "../helpers.js";
import { REFUND_TOOLS, support } from "./fixtures.js";

const toolNames = (opts: Record<string, unknown> | undefined) =>
  ((opts?.tools as Array<{ name: string }> | undefined) ?? []).map((t) => t.name);

const systemText = (opts: Record<string, unknown> | undefined) =>
  ((opts?.prompt as Array<{ role: string; content: unknown }>) ?? [])
    .filter((m) => m.role === "system")
    .map((m) => m.content)
    .join("\n");

const refundScript = () =>
  script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refund on its way."));

describe("ai-sdk: withSkills", () => {
  it("shows a skill's tools only after load_skill", async () => {
    const model = scriptedModel(refundScript());
    const result = await generateText({
      model,
      prompt: "My order A-1001 arrived damaged.",
      stopWhen: isStepCount(5),
      ...withSkills(support()),
    });
    expect(result.text).toBe("Refund on its way.");
    expect(toolNames(model.calls[0])).toEqual(["load_skill"]);
    expect(toolNames(model.calls[1])).toEqual(REFUND_TOOLS);
    expect(systemText(model.calls[0])).toContain('<skill name="refunds">');
    expect(result.steps[1]?.toolResults[0]?.output).toEqual({ order_id: "A-1001", status: "delivered", total: 42.5 });
  });

  it("refuses an unbound call: the SDK rejects inactive tools, and the guard rejects direct calls", async () => {
    const model = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry.")));
    const skills = withSkills(support());
    const result = await generateText({ model, prompt: "Refund A-1001", stopWhen: isStepCount(3), ...skills });
    const error = result.steps[0]?.content.find((c) => c.type === "tool-error");
    expect(error).toBeDefined();

    const execute = skills.tools.issue_refund?.execute as (a: unknown, o: unknown) => Promise<unknown>;
    await expect(
      execute({ order_id: "A-1001", amount: 5 }, { toolCallId: "x", messages: [], context: undefined }),
    ).rejects.toThrow("issue_refund is not available. Load the refunds skill first.");
  });

  it("emits skill_load and tool_call events into a core trace() scope", async () => {
    const { events } = await trace(() =>
      generateText({
        model: scriptedModel(refundScript()),
        prompt: "My order arrived damaged.",
        stopWhen: isStepCount(5),
        ...withSkills(support()),
      }),
    );
    const load = events.find((e) => e.type === "skill_load");
    expect(load).toMatchObject({
      skill: "refunds",
      via: "model",
      status: "loaded",
      tools: ["lookup_order", "issue_refund"],
    });
    const calls = events.filter((e) => e.type === "tool_call").map((e) => [e.tool_name, e.call_id]);
    expect(calls).toEqual([
      ["load_skill", "call_1"],
      ["lookup_order", "call_2"],
    ]);
  });

  it("composes with the user's prepareStep: activeTools intersect, instructions append, other fields win", async () => {
    const model = scriptedModel(refundScript());
    const seen: number[] = [];
    await generateText({
      model,
      instructions: "Base.",
      prompt: "Refund please.",
      stopWhen: isStepCount(5),
      ...withSkills(support(), {
        prepareStep: ({ stepNumber }) => {
          seen.push(stepNumber);
          return stepNumber === 1
            ? { activeTools: ["lookup_order", "draft_reply"], instructions: "Theirs.", toolChoice: "required" }
            : undefined;
        },
      }),
    });
    expect(seen).toEqual([0, 1, 2]);
    expect(toolNames(model.calls[1])).toEqual(["lookup_order"]);
    expect(model.calls[1]?.toolChoice).toEqual({ type: "required" });
    expect(systemText(model.calls[0]).startsWith("Base.")).toBe(true);
    expect(systemText(model.calls[1]).startsWith("Theirs.")).toBe(true);
    expect(systemText(model.calls[1])).toContain("<available_skills>");
  });

  it("keeps two concurrent conversations apart with one shared spread", async () => {
    const skills = withSkills(support());
    const a = scriptedModel(refundScript());
    const b = scriptedModel(script(load("docs"), call("search_docs", { query: "returns" }), say("Here.")));
    const [ra, rb] = await Promise.all([
      generateText({ model: a, prompt: "Refund A-1001", stopWhen: isStepCount(5), ...skills }),
      generateText({ model: b, prompt: "How do returns work?", stopWhen: isStepCount(5), ...skills }),
    ]);
    expect(toolNames(a.calls[1])).toEqual(REFUND_TOOLS);
    expect(toolNames(b.calls[1])).toEqual(["load_skill", "search_docs", "draft_reply"]);
    expect(ra.steps[1]?.toolResults[0]?.toolName).toBe("lookup_order");
    expect(rb.steps[1]?.toolResults[0]?.output).toEqual(["Result for returns"]);
  });

  it("rebuilds the session from the transcript on a later request", async () => {
    const skills = withSkills(support());
    const first = await generateText({
      model: scriptedModel(script(load("refunds"), say("Loaded."))),
      prompt: "Refund A-1001",
      stopWhen: isStepCount(3),
      ...skills,
    });
    const model = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Done.")));
    const second = await generateText({
      model,
      messages: [
        { role: "user", content: "Refund A-1001" },
        ...first.responseMessages,
        { role: "user", content: "Go ahead." },
      ],
      stopWhen: isStepCount(3),
      ...skills,
    });
    expect(toolNames(model.calls[0])).toEqual(REFUND_TOOLS);
    expect(second.steps[0]?.toolResults[0]?.output).toEqual({ refund_id: "R-1001" });
  });

  it("works with streamText and ToolLoopAgent", async () => {
    const model = scriptedModel(refundScript());
    const stream = streamText({ model, prompt: "Refund", stopWhen: isStepCount(5), ...withSkills(support()) });
    expect(await stream.text).toBe("Refund on its way.");
    expect(toolNames(model.calls[1])).toEqual(REFUND_TOOLS);

    const agentModel = scriptedModel(refundScript());
    const agent = new ToolLoopAgent({ model: agentModel, stopWhen: isStepCount(5), ...withSkills(support()) });
    const out = await agent.generate({ prompt: "Refund" });
    expect(out.text).toBe("Refund on its way.");
    expect(toolNames(agentModel.calls[1])).toEqual(REFUND_TOOLS);
  });

  it("runs triggers and the router on the first step and keeps their loads for the whole run", async () => {
    const skills = support({ router: keywordRouter({ topK: 1 }) });
    const model = scriptedModel(script(call("lookup_order", { order_id: "A-1001" }), say("Done.")));
    await generateText({
      model,
      prompt: "refund money back damaged",
      stopWhen: isStepCount(3),
      ...withSkills(skills),
    });
    expect(toolNames(model.calls[0])).toEqual(REFUND_TOOLS);
    expect(toolNames(model.calls[1])).toEqual(REFUND_TOOLS);
    expect(systemText(model.calls[1])).toContain('<skill name="refunds">');
  });

  it("keeps a trigger load on a later turn, when the chat server sends a fresh messages array", async () => {
    const skills = new SkillRegistry(
      [
        defineSkill({
          name: "orders",
          description: "Orders.",
          instructions: "Quote the order id.",
          tools: ["lookup_order"],
          loading: "trigger",
          triggers: [{ input: { regex: "\\b[A-Z]-\\d{4}\\b" } }],
        }),
      ],
      { tools: TOOLS, unbound: "ambient" },
    );
    const turn2 = scriptedModel(script(call("lookup_order", { order_id: "A-1001" }), say("Delivered.")));
    const result = await generateText({
      model: turn2,
      messages: [
        { role: "user", content: "Where is A-1001?" },
        { role: "assistant", content: "Let me check." },
        { role: "user", content: "Any news?" },
      ],
      stopWhen: isStepCount(3),
      ...withSkills(skills),
    });
    expect(toolNames(turn2.calls[0])).toContain("lookup_order");
    expect(systemText(turn2.calls[0])).toContain("Quote the order id.");
    expect(result.steps[0]?.toolResults[0]?.toolName).toBe("lookup_order");
  });

  it("reads code loads from runtimeContext with stateFrom", async () => {
    const reg = support();
    const saved = reg.session();
    saved.load("docs");
    const model = scriptedModel(script(say("Hi.")));
    await generateText({
      model,
      prompt: "hi",
      runtimeContext: { skills: saved.state },
      ...withSkills(reg, { stateFrom: (ctx) => ctx.skills as never }),
    });
    expect(toolNames(model.calls[0])).toEqual(["load_skill", "search_docs", "draft_reply"]);
  });

  it("adds always-active extra tools and rejects a name clash", async () => {
    const ping = tool({ description: "Ping.", inputSchema: z.object({}), execute: async () => "pong" });
    const model = scriptedModel(script(call("ping"), say("ok")));
    const result = await generateText({
      model,
      prompt: "ping",
      stopWhen: isStepCount(3),
      ...withSkills(support(), { tools: { ping } }),
    });
    expect(toolNames(model.calls[0])).toEqual(["load_skill", "ping"]);
    expect(result.steps[0]?.toolResults[0]?.output).toBe("pong");
    expect(() => withSkills(support(), { tools: { issue_refund: ping } })).toThrow(/both in the registry/);
  });

  it("returns failed loads as error text the model can read", async () => {
    const model = scriptedModel(script(load("nope"), say("ok")));
    const result = await generateText({ model, prompt: "x", stopWhen: isStepCount(3), ...withSkills(support()) });
    const prompt = model.calls[1]?.prompt as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const toolMsg = prompt.find((m) => m.role === "tool");
    expect(toolMsg?.content[0]?.output).toEqual({ type: "error-text", value: 'No skill named "nope".' });
    expect(result.text).toBe("ok");
  });
});

describe("ai-sdk: coreTools", () => {
  it("binds native AI SDK tools and passes the call options through", async () => {
    let seen: { toolCallId?: string; messages?: unknown[] } = {};
    const native = {
      lookup_order: tool({
        description: "Look up an order.",
        inputSchema: z.object({ order_id: z.string() }),
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
        execute: async ({ order_id }, opts) => {
          seen = opts;
          return { order_id, status: "shipped" };
        },
      }),
    };
    const reg = new SkillRegistry(
      [defineSkill({ name: "orders", description: "Orders.", instructions: "", tools: ["lookup_order"] })],
      { tools: await coreTools(native) },
    );
    expect(reg.tools.get("lookup_order")?.input_schema).toMatchObject({
      type: "object",
      properties: { order_id: { type: "string" } },
    });
    const skills = withSkills(reg);
    expect(skills.tools.lookup_order?.providerOptions).toEqual({ anthropic: { cacheControl: { type: "ephemeral" } } });
    const model = scriptedModel(script(load("orders"), call("lookup_order", { order_id: "A-1" }), say("ok")));
    const result = await generateText({ model, prompt: "where", stopWhen: isStepCount(4), ...skills });
    expect(result.steps[1]?.toolResults[0]?.output).toEqual({ order_id: "A-1", status: "shipped" });
    expect(seen.toolCallId).toBe("call_2");
    expect(seen.messages?.length).toBeGreaterThan(0);

    // Through session.call (a plain loop), the call id still reaches the native tool.
    const s = reg.session();
    s.load("orders");
    await s.call("lookup_order", { order_id: "A-2" }, { callId: "direct" });
    expect(seen.toolCallId).toBe("direct");
  });

  it("rejects tools without execute", async () => {
    const bare = tool({ description: "No execute.", inputSchema: z.object({}) });
    await expect(coreTools({ bare })).rejects.toThrow(/no execute function/);
  });
});

describe("ai-sdk: expose deferred with @ai-sdk/anthropic", () => {
  it("declares bindable tools with defer_loading and surfaces them with tool_reference blocks", async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const replies = [
      { type: "tool_use", id: "toolu_1", name: "load_skill", input: { name: "refunds" } },
      { type: "text", text: "Loaded." },
    ];
    const anthropic = createAnthropic({
      apiKey: "test",
      fetch: async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)));
        const block = replies[bodies.length - 1];
        return new Response(
          JSON.stringify({
            id: `msg_${bodies.length}`,
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [block],
            stop_reason: block?.type === "tool_use" ? "tool_use" : "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
          { headers: { "content-type": "application/json" } },
        );
      },
    });
    await generateText({
      model: anthropic("claude-test"),
      prompt: "Refund A-1001",
      stopWhen: isStepCount(3),
      ...withSkills(support(), { expose: "deferred" }),
    });
    const tools = (b: Record<string, unknown> | undefined) =>
      ((b?.tools ?? []) as Array<{ name: string; defer_loading?: boolean }>).map((t) => [
        t.name,
        t.defer_loading ?? false,
      ]);
    const declared = [
      ["load_skill", false],
      ["draft_reply", true],
      ["issue_refund", true],
      ["lookup_order", true],
      ["search_docs", true],
    ];
    expect(tools(bodies[0])).toEqual(declared);
    expect(tools(bodies[1])).toEqual(declared); // the tools block never changes
    const messages = bodies[1]?.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>;
    const result = messages.at(-1)?.content.find((b) => b.type === "tool_result");
    expect(result?.content).toEqual([
      expect.objectContaining({ type: "text" }),
      { type: "tool_reference", tool_name: "lookup_order" },
      { type: "tool_reference", tool_name: "issue_refund" },
    ]);
  });
});

describe("ai-sdk: history never opens a tool_called trigger", () => {
  const registry = (verify: () => unknown) =>
    new SkillRegistry(
      [
        defineSkill({ name: "lookup", description: "Look up.", instructions: "Look up.", tools: ["verify_identity"] }),
        defineSkill({
          name: "admin-refunds",
          description: "Big refunds.",
          instructions: "Only after verification.",
          tools: ["big_refund"],
          loading: "trigger",
          triggers: [{ tool_called: "verify_identity" }],
        }),
      ],
      {
        tools: [
          { name: "verify_identity", input_schema: { type: "object" }, execute: async () => verify() },
          { name: "big_refund", input_schema: { type: "object" }, execute: async () => "refunded" },
        ],
      },
    );
  const offeredAfterVerify = async (reg: SkillRegistry) => {
    const model = scriptedModel(
      script(load("lookup"), call("verify_identity", {}), call("big_refund", {}), say("Done.")),
    );
    await generateText({ model, prompt: "Refund me", stopWhen: isStepCount(6), ...withSkills(reg) });
    expect(model.calls.length).toBeGreaterThan(3);
    return toolNames(model.calls[3]);
  };

  it("keeps a failed verification from unlocking the gated tool on the next step", async () => {
    const fail = () => {
      throw new Error("identity mismatch");
    };
    expect(await offeredAfterVerify(registry(fail))).not.toContain("big_refund");
  });

  it("does not rebuild the trigger from a successful call in history either (v0.1 known limit)", async () => {
    expect(await offeredAfterVerify(registry(() => "verified"))).not.toContain("big_refund");
  });
});
