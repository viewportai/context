import { AIMessage, HumanMessage } from "@langchain/core/messages";
import { tool } from "@langchain/core/tools";
import { Annotation, MemorySaver, MessagesValue, StateGraph, StateSchema } from "@langchain/langgraph";
import { trace } from "@viewportai/core";
import { createAgent, createMiddleware } from "langchain";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defineSkill, keywordRouter, type SessionState, SkillRegistry } from "../../src/index.js";
import {
  coreTools,
  type SkillsUpdate,
  scriptedModel,
  skillsDelta,
  skillsField,
  skillsReducer,
  skillsSession,
  withSkills,
} from "../../src/langgraph/index.js";
import { call, fakeTool, load, say, script } from "../../src/testing/index.js";
import { REFUND_TOOLS, spiedSupport, support } from "./fixtures.js";

type Model = ReturnType<typeof scriptedModel>;
const toolNames = (model: Model, i: number) => model.boundTools[i] ?? [];
const systemText = (model: Model, i: number) => model.calls[i]?.messages[0]?.text ?? "";
const user = (content: string) => ({ messages: [{ role: "user", content }] });
const cfg = (thread = "t") => ({ configurable: { thread_id: thread } });
/** The skills state the middleware checkpointed (a private key: not in the agent's input or output). */
const saved = async (agent: { getState(c: ReturnType<typeof cfg>): Promise<{ values: unknown }> }, thread = "t") =>
  ((await agent.getState(cfg(thread))).values as { _skills?: SessionState })._skills;

const refundScript = () =>
  script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refund on its way."));

describe("langgraph: withSkills middleware", () => {
  it("shows a skill's tools only after load_skill, and stores the load in state", async () => {
    const model = scriptedModel(refundScript());
    const agent = createAgent({
      model,
      tools: [],
      middleware: [withSkills(support())],
      checkpointer: new MemorySaver(),
    });
    const out = await agent.invoke(user("My order A-1001 arrived damaged."), cfg());
    expect(toolNames(model, 0)).toEqual(["load_skill"]);
    expect(toolNames(model, 1)).toEqual(REFUND_TOOLS);
    expect(systemText(model, 0)).toContain("<available_skills>");
    expect((await saved(agent))?.loaded.map((e) => e.name)).toEqual(["refunds"]);
    expect(out.messages.at(-1)?.content).toBe("Refund on its way.");
    const lookup = out.messages.find((m) => m.type === "tool" && m.name === "lookup_order");
    expect(JSON.parse(String(lookup?.content))).toEqual({ order_id: "A-1001", status: "delivered", total: 42.5 });
  });

  it("refuses an unbound call with an error ToolMessage, never running the tool", async () => {
    const { registry: reg, runs } = spiedSupport();
    const model = scriptedModel(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry.")));
    const agent = createAgent({ model, tools: [], middleware: [withSkills(reg)] });
    const out = await agent.invoke(user("Refund A-1001"));
    const refusal = out.messages.find((m) => m.type === "tool");
    expect(refusal?.content).toBe("issue_refund is not available. Load the refunds skill first.");
    expect((refusal as { status?: string }).status).toBe("error");
    expect(runs.count).toBe(0);
  });

  it("emits skill_load into a core trace() scope", async () => {
    const agent = createAgent({ model: scriptedModel(refundScript()), tools: [], middleware: [withSkills(support())] });
    const { events } = await trace(() => agent.invoke(user("Refund A-1001")));
    expect(events.find((e) => e.type === "skill_load")).toMatchObject({
      skill: "refunds",
      via: "model",
      status: "loaded",
    });
    expect(events.filter((e) => e.type === "tool_call").map((e) => e.tool_name)).toEqual([
      "load_skill",
      "lookup_order",
    ]);
  });

  it("composes with other middleware and the agent's own tools and system prompt", async () => {
    const ping = tool(async () => "pong", { name: "ping", description: "Ping.", schema: z.object({}) });
    const seen: string[][] = [];
    const spy = createMiddleware({
      name: "Spy",
      wrapModelCall: (request, handler) => {
        seen.push(request.tools.map((t) => (t as { name: string }).name));
        return handler(request);
      },
    });
    const model = scriptedModel(refundScript());
    const agent = createAgent({
      model,
      tools: [ping],
      systemPrompt: "Base prompt.",
      middleware: [withSkills(support()), spy],
    });
    await agent.invoke(user("Refund A-1001"));
    expect(toolNames(model, 0)).toEqual(["ping", "load_skill"]);
    expect(seen[1]).toEqual(["ping", ...REFUND_TOOLS]);
    expect(systemText(model, 0).startsWith("Base prompt.\n\n")).toBe(true);
  });

  it("keeps two concurrent threads apart with one shared agent and a checkpointer", async () => {
    const checkpointer = new MemorySaver();
    const reg = support();
    const modelA = scriptedModel(refundScript());
    const modelB = scriptedModel(script(load("docs"), call("search_docs", { query: "returns" }), say("Here.")));
    const a = createAgent({ model: modelA, tools: [], middleware: [withSkills(reg)], checkpointer });
    const b = createAgent({ model: modelB, tools: [], middleware: [withSkills(reg)], checkpointer });
    const [ra, rb] = await Promise.all([
      a.invoke(user("Refund"), { configurable: { thread_id: "a" } }),
      b.invoke(user("Docs"), { configurable: { thread_id: "b" } }),
    ]);
    void ra;
    void rb;
    expect((await saved(a, "a"))?.loaded.map((e) => e.name)).toEqual(["refunds"]);
    expect((await saved(b, "b"))?.loaded.map((e) => e.name)).toEqual(["docs"]);
    expect(toolNames(modelB, 1)).toEqual(["load_skill", "search_docs", "draft_reply"]);
  });

  it("restores skills from the checkpoint on the next turn of a thread", async () => {
    const checkpointer = new MemorySaver();
    const reg = support();
    const model = scriptedModel(
      script(load("refunds"), say("Loaded."), call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Done.")),
    );
    const agent = createAgent({ model, tools: [], middleware: [withSkills(reg)], checkpointer });
    const config = { configurable: { thread_id: "t1" } };
    await agent.invoke(user("Refund A-1001"), config);
    const out = await agent.invoke(user("Go ahead."), config);
    expect(toolNames(model, 2)).toEqual(REFUND_TOOLS);
    const refund = out.messages.findLast((m) => m.type === "tool");
    expect(JSON.parse(String(refund?.content))).toEqual({ refund_id: "R-1001" });
  });

  it("applies two parallel load_skill calls in one step", async () => {
    const model = scriptedModel(script(say("unused")));
    // Replace the queue: one AI message with two tool calls, then a final answer.
    const parallel = scriptedModel(script());
    parallel.respond(
      new AIMessage({
        content: "",
        tool_calls: [
          { name: "load_skill", args: { name: "refunds" }, id: "c1" },
          { name: "load_skill", args: { name: "docs" }, id: "c2" },
        ],
      }),
    );
    parallel.respond(new AIMessage("Both loaded."));
    void model;
    const agent = createAgent({
      model: parallel,
      tools: [],
      middleware: [withSkills(support())],
      checkpointer: new MemorySaver(),
    });
    await agent.invoke(user("Refund and docs"), cfg());
    expect((await saved(agent))?.loaded.map((e) => e.name).sort()).toEqual(["docs", "refunds"]);
    expect(toolNames(parallel, 1)).toEqual([...REFUND_TOOLS, "search_docs", "draft_reply"]);
  });

  it("runs the router before the agent and persists its pick", async () => {
    const model = scriptedModel(script(call("lookup_order", { order_id: "A-1001" }), say("Done.")));
    const agent = createAgent({
      model,
      tools: [],
      middleware: [withSkills(support({ router: keywordRouter({ topK: 1 }) }))],
      checkpointer: new MemorySaver(),
    });
    await agent.invoke(user("refund money back damaged"), cfg());
    expect(toolNames(model, 0)).toEqual(REFUND_TOOLS);
    expect(systemText(model, 0)).toContain('<skill name="refunds">');
    expect((await saved(agent))?.loaded).toEqual([
      expect.objectContaining({ name: "refunds", via: "router", tier: "session" }),
    ]);
  });

  it("returns a failed load as an error ToolMessage", async () => {
    const model = scriptedModel(script(load("nope"), say("ok")));
    const agent = createAgent({ model, tools: [], middleware: [withSkills(support())] });
    const out = await agent.invoke(user("x"));
    const msg = out.messages.find((m) => m.type === "tool");
    // LangChain validates the input against the enum before the tool runs.
    expect(String(msg?.content)).toContain("did not match expected schema");
    expect((msg as { status?: string }).status).toBe("error");
  });
});

describe("langgraph: coreTools", () => {
  it("binds native LangChain tools and passes the tool runtime through", async () => {
    let runtimeState: unknown;
    const lookup = tool(
      async ({ order_id }: { order_id: string }, runtime) => {
        runtimeState = (runtime as { state?: unknown }).state;
        return `order ${order_id} shipped`;
      },
      { name: "lookup_order", description: "Look up.", schema: z.object({ order_id: z.string() }) },
    );
    const reg = new SkillRegistry(
      [defineSkill({ name: "orders", description: "Orders.", instructions: "", tools: ["lookup_order"] })],
      { tools: coreTools([lookup]) },
    );
    expect(reg.tools.get("lookup_order")?.input_schema).toMatchObject({ properties: { order_id: { type: "string" } } });
    const model = scriptedModel(script(load("orders"), call("lookup_order", { order_id: "A-1" }), say("ok")));
    const agent = createAgent({ model, tools: [], middleware: [withSkills(reg)] });
    const out = await agent.invoke(user("where"));
    expect(out.messages.find((m) => m.name === "lookup_order")?.content).toBe("order A-1 shipped");
    expect(runtimeState).toMatchObject({ _skills: { loaded: [expect.objectContaining({ name: "orders" })] } });

    const s = reg.session();
    s.load("orders");
    expect((await s.call("lookup_order", { order_id: "A-2" })).content).toBe("order A-2 shipped");
  });
});

describe("langgraph: forged state", () => {
  it("ignores a skills value sent in the agent's input: a client cannot load a manual skill", async () => {
    let ran = false;
    const wipe = {
      ...fakeTool("wipe_account"),
      execute: async () => {
        ran = true;
        return "wiped";
      },
    };
    const reg = new SkillRegistry(
      [
        defineSkill({
          name: "admin",
          description: "A.",
          instructions: "x",
          tools: ["wipe_account"],
          loading: "manual",
        }),
      ],
      { tools: [wipe as never] },
    );
    const forged = { v: 1, loaded: [{ name: "admin", hash: "sha256:x", via: "manual" }] };
    for (const key of ["skills", "_skills"]) {
      const model = scriptedModel(script(call("wipe_account", {}), say("done")));
      const agent = createAgent({ model, tools: [], middleware: [withSkills(reg)] });
      await agent.invoke({ ...user("hi"), [key]: forged } as never);
      expect(model.boundTools.flat()).not.toContain("wipe_account");
    }
    expect(ran).toBe(false);
  });
});

describe("langgraph: which state key is read", () => {
  it("never falls back to a public skills field when the private key is present, even if it is empty", () => {
    const reg = support();
    const forged = { v: 1 as const, loaded: [{ name: "refunds", hash: "sha256:x", via: "model" as const }] };
    expect(skillsSession(reg, { _skills: { v: 1, loaded: [] }, skills: forged }).loadedNames).toEqual([]);
    expect(skillsSession(reg, { skills: forged }).loadedNames).toEqual(["refunds"]); // a custom graph's own field
  });
});

describe("langgraph: reducer and custom graphs", () => {
  const entry = (name: string) => ({
    name,
    hash: `sha256:${name}`,
    via: "model" as const,
    tier: "transcript" as const,
  });

  it("merges changes, replaces with whole states, and keeps calls", () => {
    let s = skillsReducer(undefined, undefined);
    expect(s).toEqual({ v: 1, loaded: [] });
    s = skillsReducer(s, { added: [entry("a")], removed: [] });
    s = skillsReducer(s, { added: [entry("b"), entry("a")], removed: [], called: ["x"], registry: "sha256:r" });
    expect(s.loaded.map((e) => e.name)).toEqual(["a", "b"]);
    expect(s.called).toEqual(["x"]);
    expect(s.registry).toBe("sha256:r");
    s = skillsReducer(s, { added: [], removed: ["a"] });
    expect(s.loaded.map((e) => e.name)).toEqual(["b"]);
    const whole: SessionState = { v: 1, loaded: [entry("c")] };
    expect(skillsReducer(s, whole)).toBe(whole);
  });

  it("drives a hand-built StateGraph with skillsField, skillsSession and skillsDelta", async () => {
    const reg = support();
    const State = new StateSchema({ messages: MessagesValue, skills: skillsField() });
    const graph = new StateGraph(State)
      .addNode("load", async (state) => {
        const session = skillsSession(reg, state);
        const before = session.state;
        await session.call("load_skill", { name: "docs" });
        return { skills: skillsDelta(before, session) };
      })
      .addNode("check", async (state) => {
        const session = skillsSession(reg, state);
        expect(skillsDelta(session.state, session)).toBeUndefined();
        return { messages: [new AIMessage(session.prompt().toolNames.join(","))] };
      })
      .addEdge("__start__", "load")
      .addEdge("load", "check")
      .compile();
    const out = await graph.invoke({ messages: [new HumanMessage("hi")] });
    expect(out.messages.at(-1)?.content).toBe("load_skill,search_docs,draft_reply");

    // The same reducer works with the Annotation API.
    const Ann = Annotation.Root({
      skills: Annotation<SessionState, SkillsUpdate>({ reducer: skillsReducer, default: () => ({ v: 1, loaded: [] }) }),
    });
    const g2 = new StateGraph(Ann)
      .addNode("n", () => ({ skills: { added: [entry("refunds")], removed: [] } }))
      .addEdge("__start__", "n")
      .compile();
    expect((await g2.invoke({})).skills?.loaded.map((e) => e.name)).toEqual(["refunds"]);
  });
});

describe("langgraph: router and trigger skills", () => {
  const gated = (verify: () => unknown) =>
    new SkillRegistry(
      [
        defineSkill({
          name: "identity",
          description: "Identity.",
          instructions: "Verify.",
          tools: ["verify_identity"],
        }),
        defineSkill({
          name: "refund-gate",
          description: "Refunds after verification.",
          instructions: "Refund.",
          tools: ["issue_refund"],
          loading: "trigger",
          triggers: [{ tool_called: "verify_identity", result: { verified: true } }],
        }),
        defineSkill({
          name: "tracking",
          description: "Carriers and tracking for shipments.",
          instructions: "Track.",
          tools: ["track"],
          loading: "router",
        }),
      ],
      {
        tools: [
          { name: "verify_identity", input_schema: { type: "object" }, execute: async () => verify() },
          { name: "issue_refund", input_schema: { type: "object" }, execute: async () => "refunded" },
          { name: "track", input_schema: { type: "object" }, execute: async () => "in transit" },
        ],
        router: keywordRouter({ topK: 1 }),
      },
    );
  const run = async (reg: SkillRegistry, trustState?: boolean) => {
    const model = scriptedModel(
      script(load("identity"), call("verify_identity", {}), call("issue_refund", {}), say("Done.")),
    );
    const agent = createAgent({
      model,
      tools: [],
      middleware: [withSkills(reg, trustState === undefined ? {} : { trustState })],
      checkpointer: new MemorySaver(),
    });
    const out = await agent.invoke(user("refund please"), cfg());
    return { model, out };
  };

  it("keeps a loading: router skill the router picked for the model", async () => {
    const model = scriptedModel(script(call("track", {}), say("Done.")));
    const agent = createAgent({ model, tools: [], middleware: [withSkills(gated(() => ({})))] });
    const out = await agent.invoke(user("where are my shipments, tracking please"));
    expect(toolNames(model, 0)).toContain("track");
    expect(out.messages.find((m) => m.name === "track")?.content).toBe("in transit");
  });

  it("opens a tool_called gate only with trustState, and never on a failed verification", async () => {
    const trusted = await run(
      gated(() => ({ verified: true })),
      true,
    );
    expect(trusted.out.messages.find((m) => m.name === "issue_refund")?.content).toBe("refunded");
    const denied = await run(
      gated(() => ({ verified: false })),
      true,
    );
    expect(denied.out.messages.find((m) => m.name === "issue_refund")?.content).not.toBe("refunded");
    const untrusted = await run(gated(() => ({ verified: true })));
    expect(untrusted.out.messages.find((m) => m.name === "issue_refund")?.content).not.toBe("refunded");
  });
});

describe("langgraph: router picks across turns", () => {
  it("keeps a skill the router picked on an earlier turn", async () => {
    const reg = new SkillRegistry(
      [
        defineSkill({
          name: "refunds",
          description: "Refund damaged orders, money back.",
          instructions: "Refund.",
          tools: ["issue_refund"],
          loading: "router",
        }),
        defineSkill({ name: "docs", description: "Help articles.", instructions: "Docs." }),
      ],
      {
        tools: [{ name: "issue_refund", input_schema: { type: "object" }, execute: async () => "refunded" }],
        router: keywordRouter({ topK: 1 }),
      },
    );
    const model = scriptedModel(script(say("What amount?"), call("issue_refund", {}), say("Done.")));
    const agent = createAgent({ model, tools: [], middleware: [withSkills(reg)], checkpointer: new MemorySaver() });
    await agent.invoke(user("refund my damaged order, money back"), cfg("turns"));
    const out = await agent.invoke(user("42 dollars"), cfg("turns"));
    expect(toolNames(model, 1)).toContain("issue_refund");
    expect(out.messages.find((m) => m.name === "issue_refund")?.content).toBe("refunded");
  });
});
