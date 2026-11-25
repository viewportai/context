// A support agent's context under a token budget: per-request extras that give way in priority order, and skill
// loads that are refused (or evict older loads) when they would not fit. No model, no API key.
import assert from "node:assert/strict";
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// #region registry
const skills = await loadSkills("../quickstart/skills", {
  tools: [lookupOrder, issueRefund, searchDocs],
  instructions:
    "You are the support agent for Acme Outfitters. Resolve the customer's issue in as few turns as possible.",
  budget: 550, // input tokens Context may use per request
});
// #endregion

// #region extras
const orderHistory = Array.from({ length: 12 }, (_, i) => `Order A-${1000 + i}: delivered, total $${40 + i}.`);
const session = skills.session();
const prompt = session.prompt("My order A-1001 arrived damaged.", {
  extra: [
    { id: "date", text: "Today is 2026-11-25.", truncate: false }, // never cut, never dropped
    { id: "order_history", text: orderHistory.join("\n\n"), priority: 20 }, // gives way first
    { id: "policy", text: "Damaged items: refund without a return.", priority: 60 },
  ],
});

console.log(prompt.explain());
console.log(prompt.dropped); // [{ id: "order_history", action: "truncated", tokens_saved: ... }]
// #endregion
assert.equal(prompt.budget.ok, true);
assert.deepEqual(
  prompt.dropped.map((d) => [d.id, d.action]),
  [["order_history", "truncated"]],
);
assert.ok(prompt.system.includes("Today is 2026-11-25."));
assert.ok(prompt.system.includes("Damaged items: refund without a return."));
assert.ok(prompt.system.includes("[truncated"));

// #region evict
// By default a load that does not fit unloads older model, router and trigger loads, lowest priority first.
await session.call("load_skill", { name: "docs" });
const loaded = await session.call("load_skill", { name: "refunds" });
console.log(loaded.load?.evicted); // ["docs"]: its tools unbind on the next step
session.prompt(); // the model's next step
console.log(session.prompt().toolNames); // ["load_skill", "lookup_order", "issue_refund"]
// #endregion
assert.deepEqual(loaded.load?.evicted, ["docs"]);
assert.deepEqual(session.prompt().toolNames, ["load_skill", "lookup_order", "issue_refund"]);

// #region reject
// on_over_budget "reject" keeps what is loaded; the model reads why, and what it can do (it cannot unload).
const strict = skills.configure({ onOverBudget: "reject" }).session();
await strict.call("load_skill", { name: "docs" });
const refused = await strict.call("load_skill", { name: "refunds" });
console.log(refused.content); // Loading refunds needs 220 tokens; only 176 are free. Continue with the skills already loaded.
// #endregion
assert.equal(refused.load?.status, "over_budget");
assert.match(
  refused.content,
  /^Loading refunds needs \d+ tokens; only \d+ are free\. Continue with the skills already loaded\.$/,
);
assert.deepEqual(strict.prompt().toolNames, ["load_skill", "search_docs"]);
