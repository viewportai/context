import { trace } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { withSkills as anthropicLoop } from "../../src/anthropic/index.js";
import { defineSkill, SkillRegistry } from "../../src/index.js";
import { type FunctionCallOutput, type OpenAISkills, withSkills as openaiLoop } from "../../src/openai/index.js";
import { call, load, type Script, say, script } from "../../src/testing/index.js";
import { TOOLS } from "../helpers.js";
import { REFUND_TOOLS, spiedSupport, support } from "./fixtures.js";

type Req = Record<string, unknown>;
const names = (tools: unknown) => (tools as Array<{ name?: string }>).map((t) => t.name);

/** A fake Messages API: each create() plays the next script step. Records requests. */
function fakeAnthropic(s: Script) {
  const requests: Req[] = [];
  let i = 0;
  return {
    requests,
    create(req: Req) {
      requests.push(structuredClone(req));
      const step = s.steps[i++];
      if (!step || step.kind === "say") {
        return { stop_reason: "end_turn", content: [{ type: "text", text: step?.text ?? "" }] };
      }
      const name = step.kind === "load" ? "load_skill" : step.tool;
      const input = step.kind === "load" ? { name: step.skill } : step.args;
      return { stop_reason: "tool_use", content: [{ type: "tool_use", id: `tu_${i}`, name, input }] };
    },
  };
}

/** A fake Responses API. */
function fakeOpenAI(s: Script) {
  const requests: Req[] = [];
  let i = 0;
  return {
    requests,
    create(req: Req) {
      requests.push(structuredClone(req));
      const step = s.steps[i++];
      if (!step || step.kind === "say") {
        return {
          output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: step?.text }] }],
        };
      }
      const name = step.kind === "load" ? "load_skill" : step.tool;
      const args = step.kind === "load" ? { name: step.skill } : step.args;
      return { output: [{ type: "function_call", call_id: `fc_${i}`, name, arguments: JSON.stringify(args) }] };
    },
  };
}

async function runAnthropic(
  ctx: ReturnType<typeof anthropicLoop>,
  client: ReturnType<typeof fakeAnthropic>,
  text: string,
) {
  const messages: unknown[] = [{ role: "user", content: text }];
  for (let n = 0; n < 10; n++) {
    const res = client.create({ model: "m", ...(await ctx.request(messages)) });
    messages.push({ role: "assistant", content: res.content });
    if (res.stop_reason !== "tool_use") break;
    messages.push({ role: "user", content: await ctx.toolResults(messages) });
  }
  return messages;
}

async function runOpenAI(ctx: OpenAISkills<FunctionCallOutput>, client: ReturnType<typeof fakeOpenAI>, text: string) {
  const input: unknown[] = [{ role: "user", content: text }];
  for (let n = 0; n < 10; n++) {
    const res = client.create({ model: "m", ...(await ctx.request(input)) });
    input.push(...res.output);
    const results = await ctx.toolResults(input);
    if (results.length === 0) break;
    input.push(...results);
  }
  return input;
}

const refundScript = () =>
  script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refund on its way."));

describe("anthropic: withSkills host loop", () => {
  it("declares every tool deferred and surfaces loaded tools with tool_reference", async () => {
    const ctx = anthropicLoop(support());
    const client = fakeAnthropic(refundScript());
    const messages = await runAnthropic(ctx, client, "My order A-1001 arrived damaged.");
    const t0 = client.requests[0]?.tools as Array<{ name: string; defer_loading?: boolean }>;
    expect(t0.map((t) => [t.name, t.defer_loading ?? false])).toEqual([
      ["load_skill", false],
      ["draft_reply", true],
      ["issue_refund", true],
      ["lookup_order", true],
      ["search_docs", true],
    ]);
    expect(client.requests[1]?.tools).toEqual(client.requests[0]?.tools); // the cached prefix never changes
    const loadResult = (messages[2] as { content: Array<{ content: Array<{ type: string; tool_name?: string }> }> })
      .content[0];
    expect(loadResult?.content.filter((b) => b.type === "tool_reference").map((b) => b.tool_name)).toEqual([
      "lookup_order",
      "issue_refund",
    ]);
    const lookup = (messages[4] as { content: Array<{ content: Array<{ text: string }> }> }).content[0];
    expect(JSON.parse(lookup?.content[0]?.text ?? "")).toMatchObject({ order_id: "A-1001" });
    expect((messages.at(-1) as { content: Array<{ text: string }> }).content[0]?.text).toBe("Refund on its way.");
  });

  it("under bound, sends only bound tools", async () => {
    const ctx = anthropicLoop(support(), { expose: "bound" });
    const client = fakeAnthropic(refundScript());
    await runAnthropic(ctx, client, "Refund A-1001");
    expect(names(client.requests[0]?.tools)).toEqual(["load_skill"]);
    expect(names(client.requests[1]?.tools)).toEqual(REFUND_TOOLS);
  });

  it("refuses an unbound call with an error tool_result, never running the tool", async () => {
    const { registry: reg, runs } = spiedSupport();
    const messages = await runAnthropic(
      anthropicLoop(reg),
      fakeAnthropic(script(call("issue_refund", { order_id: "A-1001", amount: 5 }), say("Sorry."))),
      "Refund A-1001",
    );
    expect((messages[2] as { content: unknown[] }).content[0]).toEqual({
      type: "tool_result",
      tool_use_id: "tu_1",
      content: [{ type: "text", text: "issue_refund is not available. Load the refunds skill first." }],
      is_error: true,
    });
    expect(runs.count).toBe(0);
  });

  it("emits skill_load once into a core trace() scope, and never re-runs answered calls", async () => {
    const ctx = anthropicLoop(support());
    const { events, result } = await trace(() => runAnthropic(ctx, fakeAnthropic(refundScript()), "Refund A-1001"));
    expect(events.filter((e) => e.type === "skill_load")).toHaveLength(1);
    expect(await ctx.toolResults(result)).toEqual([]);
    expect((await ctx.session(result)).loadedNames).toEqual(["refunds"]);
  });

  it("remembers trigger loads for the conversation, which are not in the transcript", async () => {
    const reg = new SkillRegistry(
      [
        defineSkill({
          name: "orders",
          description: "Order questions.",
          instructions: "Quote the order id.",
          tools: ["lookup_order"],
          loading: "trigger",
          triggers: [{ input: { regex: "\\b[A-Z]-\\d{4}\\b" } }],
        }),
      ],
      { tools: TOOLS, unbound: "ambient" },
    );
    const ctx = anthropicLoop(reg, { expose: "bound" });
    const client = fakeAnthropic(script(call("lookup_order", { order_id: "A-1001" }), say("Delivered.")));
    await runAnthropic(ctx, client, "Where is A-1001?");
    expect(names(client.requests[0]?.tools)).toContain("lookup_order");
    expect(names(client.requests[1]?.tools)).toContain("lookup_order");
    expect(JSON.stringify(client.requests[1]?.system)).toContain("Quote the order id.");
  });
});

describe("openai: withSkills host loop", () => {
  it("sends only bound tools on Responses and appends function_call_output items", async () => {
    const ctx = openaiLoop(support());
    const client = fakeOpenAI(refundScript());
    const input = await runOpenAI(ctx, client, "Refund A-1001");
    expect(names(client.requests[0]?.tools)).toEqual(["load_skill"]);
    expect(names(client.requests[1]?.tools)).toEqual(REFUND_TOOLS);
    expect(client.requests[0]?.instructions).toContain("<available_skills>");
    expect(input[2]).toMatchObject({ type: "function_call_output", call_id: "fc_1" });
    expect(input.at(-1)).toMatchObject({ type: "message" });
  });

  it("under allowed, keeps the tools array stable and restricts with tool_choice", async () => {
    const ctx = openaiLoop(support(), { expose: "allowed" });
    const client = fakeOpenAI(refundScript());
    await runOpenAI(ctx, client, "Refund A-1001");
    expect(client.requests[1]?.tools).toEqual(client.requests[0]?.tools);
    expect(client.requests[1]?.tool_choice).toEqual({
      type: "allowed_tools",
      mode: "auto",
      tools: REFUND_TOOLS.map((name) => ({ type: "function", name })),
    });
  });

  it("refuses an unbound call and works with Chat Completions", async () => {
    const ctx = openaiLoop(support(), { api: "chat" });
    const conversation: unknown[] = [
      { role: "user", content: "Refund" },
      {
        role: "assistant",
        tool_calls: [
          {
            id: "c1",
            type: "function",
            function: { name: "issue_refund", arguments: '{"order_id":"A-1","amount":5}' },
          },
        ],
      },
    ];
    expect(await ctx.toolResults(conversation)).toEqual([
      { role: "tool", tool_call_id: "c1", content: "issue_refund is not available. Load the refunds skill first." },
    ]);
    const req = await ctx.request(conversation);
    expect((req.messages as Array<{ role: string }>)[0]?.role).toBe("system");
  });

  it("emits skill_load into a core trace() scope", async () => {
    const { events } = await trace(() => runOpenAI(openaiLoop(support()), fakeOpenAI(refundScript()), "Refund"));
    expect(events.find((e) => e.type === "skill_load")).toMatchObject({ skill: "refunds", via: "model" });
  });
});

describe("same-step calls", () => {
  it("refuses a tool called in the same assistant message as the load_skill that binds it", async () => {
    const { registry: reg, runs } = spiedSupport();
    const ctx = anthropicLoop(reg);
    const messages: unknown[] = [
      { role: "user", content: "Refund A-1001" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "a", name: "load_skill", input: { name: "refunds" } },
          { type: "tool_use", id: "b", name: "issue_refund", input: { order_id: "A-1001", amount: 5 } },
        ],
      },
    ];
    const [load, refund] = await ctx.toolResults(messages);
    expect(load?.is_error).toBeUndefined();
    expect(refund?.is_error).toBe(true);
    expect(refund?.content[0]).toMatchObject({ text: expect.stringMatching(/same step/) });
    expect(runs.count).toBe(0);
    // Next step: the transcript now holds the load and its result, so the tool runs.
    messages.push({ role: "user", content: [load, refund] });
    messages.push({
      role: "assistant",
      content: [{ type: "tool_use", id: "c", name: "issue_refund", input: { order_id: "A-1001", amount: 5 } }],
    });
    const [again] = await ctx.toolResults(messages);
    expect(again?.is_error).toBeUndefined();
    expect(runs.count).toBe(1);
  });
});
