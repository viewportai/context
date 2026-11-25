// LangChain v1 / LangGraph: a middleware. Loaded skills live in graph state and survive checkpoints.
import assert from "node:assert/strict";
import { MemorySaver } from "@langchain/langgraph";
import { loadSkills } from "@viewportai/context";
import { scriptedModel, withSkills } from "@viewportai/context/langgraph";
import { call, load, say, script } from "@viewportai/context/testing";
import { createAgent } from "langchain";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// #region agent
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const model = scriptedModel(script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refunded.")));

const agent = createAgent({ model, tools: [], middleware: [withSkills(skills)], checkpointer: new MemorySaver() });
const config = { configurable: { thread_id: "customer-42" } };
const out = await agent.invoke({ messages: [{ role: "user", content: "My order A-1001 arrived damaged." }] }, config);
// #endregion

console.log(model.boundTools); // what the model could call at each step
assert.deepEqual(model.boundTools[0], ["load_skill"]);
assert.deepEqual(model.boundTools[1], ["load_skill", "lookup_order", "issue_refund"]);
assert.equal(out.messages.at(-1)?.content, "Refunded.");
// Loaded skills are checkpointed with the thread under a private key (never part of the agent's input or output).
const saved = await agent.getState(config);
assert.deepEqual(
  saved.values._skills.loaded.map((e: { name: string }) => e.name),
  ["refunds"],
);
