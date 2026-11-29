// The quickstart: the region below is a complete program (the README and the docs page show it as is), and every value
// its comments show is what it prints. The checks after it run the same steps on a fresh session and assert those
// values. No model, no API key: session.call is exactly the path an adapter takes when the model calls a tool.
// #region quickstart
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // defineTool({ name: "lookup_order", ... })

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

console.log(session.prompt("My order A-1001 arrived damaged.").toolNames); // [ 'load_skill' ]   8 skills in the catalog
console.log(String(session.prompt().budget)); // 450 / 8,000 tokens (ok)

await session.call("load_skill", { name: "refunds" }); // exactly what the model does
const early = await session.call("lookup_order", { order_id: "A-1001" }); // same step as the load
console.log(early.content); // lookup_order is not available yet: the refunds skill was loaded in this same step. ...
console.log(session.prompt().toolNames); // [ 'load_skill', 'lookup_order', 'issue_refund' ]   the next step starts here
const order = await session.call("lookup_order", { order_id: "A-1001" });
console.log(order.content); // {"order_id":"A-1001","status":"delivered","total":42.5}
const refused = await session.call("search_docs", { query: "damage" });
console.log(refused.content); // search_docs is not available. Load the docs skill first.
console.log(session.prompt().explain());
// #endregion

// The same steps on a fresh session, asserting every value the comments above show.
const { strict: assert } = await import("node:assert");
const check = skills.session();
assert.deepEqual(check.prompt("My order A-1001 arrived damaged.").toolNames, ["load_skill"]);
assert.equal(check.loadable.length, 8);
assert.equal(String(check.prompt().budget), "450 / 8,000 tokens (ok)");
await check.call("load_skill", { name: "refunds" });
const checkedEarly = await check.call("lookup_order", { order_id: "A-1001" });
assert.equal(checkedEarly.refused, true);
assert.equal(
  checkedEarly.content,
  "lookup_order is not available yet: the refunds skill was loaded in this same step. Read its instructions, then call lookup_order in your next step.",
);
assert.deepEqual(check.prompt().toolNames, ["load_skill", "lookup_order", "issue_refund"]);
const checkedOrder = await check.call("lookup_order", { order_id: "A-1001" });
assert.equal(checkedOrder.refused, false);
assert.equal(checkedOrder.content, '{"order_id":"A-1001","status":"delivered","total":42.5}');
const checked = await check.call("search_docs", { query: "damage" });
assert.equal(checked.refused, true);
assert.equal(checked.content, "search_docs is not available. Load the docs skill first.");
