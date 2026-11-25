// A hand-built LangGraph StateGraph with Viewport Context, shaped for a durable runtime: the model call runs inside a
// durable step, and Context's own work (assembling the request, applying load_skill) is pure, so it is safe to run
// again on replay. `durableStep` below stands in for your runtime's step API (DBOS, Temporal activities): it records
// each step's result by id and returns the recorded result when the step runs again. The Python twin of this example
// runs the model step under real DBOS.
import assert from "node:assert/strict";
import { AIMessage, type BaseMessage, HumanMessage, ToolMessage } from "@langchain/core/messages";
import { MessagesValue, StateGraph, StateSchema } from "@langchain/langgraph";
import { loadSkills } from "@viewportai/context";
import { skillsDelta, skillsField, skillsSession } from "@viewportai/context/langgraph";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// Stand-in for a durable runtime: step results recorded by id, replayed instead of re-run.
const recorded = new Map<string, unknown>();
let modelCalls = 0;
async function durableStep<T>(id: string, fn: () => Promise<T>): Promise<T> {
  if (recorded.has(id)) return recorded.get(id) as T;
  const out = await fn();
  recorded.set(id, out);
  return out;
}
// Stand-in for a chat model: replays a scripted conversation and records which tools it was offered.
const offered: string[][] = [];
const script = [
  { name: "load_skill", args: { name: "refunds" } },
  { name: "lookup_order", args: { order_id: "A-1001" } },
];
async function callModel(system: string, tools: readonly string[], _messages: BaseMessage[]): Promise<AIMessage> {
  modelCalls++;
  offered.push([...tools]);
  assert.ok(system.includes("<available_skills>"));
  const next = script[offered.length - 1];
  return next
    ? new AIMessage({ content: "", tool_calls: [{ id: `call_${offered.length}`, ...next }] })
    : new AIMessage("Refund on its way.");
}

// #region graph
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const State = new StateSchema({ messages: MessagesValue, skills: skillsField() });

const graph = new StateGraph(State)
  // Assemble and call the model. Assembly is pure: same state, same request, on every replay.
  .addNode("model", async (state) => {
    const prompt = skillsSession(skills, state).prompt(undefined, { messages: state.messages });
    const step = `model:${state.messages.length}`; // deterministic step id from graph state
    const reply = await durableStep(step, () => callModel(prompt.system, prompt.toolNames, state.messages));
    return { messages: [reply] };
  })
  // Run the model's tool calls through the session: load_skill only changes state (no I/O), and unbound tools are
  // refused without running. Wrap your side-effecting tools' execute in a durable step of their own.
  .addNode("tools", async (state) => {
    const session = skillsSession(skills, { ...state, messages: state.messages.slice(0, -1) });
    const before = session.state;
    const last = state.messages.at(-1) as AIMessage;
    const results: ToolMessage[] = [];
    for (const call of last.tool_calls ?? []) {
      const r = await session.call(call.name, call.args, { callId: call.id as string });
      results.push(
        new ToolMessage({ content: r.content, tool_call_id: call.id as string, status: r.ok ? "success" : "error" }),
      );
    }
    return { messages: results, skills: skillsDelta(before, session) };
  })
  .addEdge("__start__", "model")
  .addConditionalEdges("model", (state) =>
    (state.messages.at(-1) as AIMessage).tool_calls?.length ? "tools" : "__end__",
  )
  .addEdge("tools", "model")
  .compile();

const out = await graph.invoke({ messages: [new HumanMessage("My order A-1001 arrived damaged.")] });
// #endregion

console.log(offered); // what the model could call at each step
assert.deepEqual(offered[0], ["load_skill"]);
assert.deepEqual(offered[1], ["load_skill", "lookup_order", "issue_refund"]);
assert.equal(out.messages.at(-1)?.content, "Refund on its way.");
assert.deepEqual(
  out.skills.loaded.map((e: { name: string }) => e.name),
  ["refunds"],
);

// Replay: run the same graph again from the same input. Every model step is answered from the record, and Context
// rebuilds the same state, so the outcome is identical and the model is not called again.
const callsBefore = modelCalls;
const replay = await graph.invoke({ messages: [new HumanMessage("My order A-1001 arrived damaged.")] });
assert.equal(modelCalls, callsBefore);
assert.deepEqual(
  replay.messages.map((m: BaseMessage) => m.content),
  out.messages.map((m: BaseMessage) => m.content),
);
assert.deepEqual(replay.skills, out.skills);
