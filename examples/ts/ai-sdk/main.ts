// Vercel AI SDK 7: spread withSkills(skills) into generateText. A scripted model stands in for a real one (no key).
import assert from "node:assert/strict";
import { loadSkills } from "@viewportai/context";
import { scriptedModel, withSkills } from "@viewportai/context/ai-sdk";
import { call, load, say, script } from "@viewportai/context/testing";
import { generateText, isStepCount } from "ai";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// #region agent
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const model = scriptedModel(script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Refunded.")));
const prompt = "My order A-1001 arrived damaged.";

const result = await generateText({ model, prompt, stopWhen: isStepCount(10), ...withSkills(skills) });
// #endregion

const seen = model.calls.map((c) => (c.tools as Array<{ name: string }> | undefined)?.map((t) => t.name) ?? []);
console.log(seen); // what the model could call at each step
assert.deepEqual(seen[0], ["load_skill"]);
assert.deepEqual(seen[1], ["load_skill", "lookup_order", "issue_refund"]);
assert.equal(result.text, "Refunded.");
