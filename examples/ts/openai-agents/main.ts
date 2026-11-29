// OpenAI Agents SDK: a clone of your agent whose tools enable per turn. The run context is the session.
import assert from "node:assert/strict";
import { Agent, run } from "@openai/agents";
import { loadSkills } from "@viewportai/context";
import { runOptions, scriptedModel, withSkills } from "@viewportai/context/openai-agents";
import { call, load, say, script } from "@viewportai/context/testing";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// #region agent
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const model = scriptedModel(script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refunded.")));

const agent = withSkills(skills, new Agent({ name: "support", instructions: "You are a support agent.", model }));
const session = skills.session(); // one per conversation; keep it for the next turn
const result = await run(agent, "My order A-1001 arrived damaged.", { context: session, ...runOptions(session) });
// #endregion

console.log(model.toolNames); // what the model could call at each turn
assert.deepEqual(model.toolNames[0], ["load_skill"]);
assert.deepEqual(model.toolNames[1], ["load_skill", "lookup_order", "issue_refund"]);
assert.equal(result.finalOutput, "Refunded.");
assert.deepEqual(session.loadedNames, ["support-voice", "refunds"]);
