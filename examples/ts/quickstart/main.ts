// The README quickstart (`make docs` checks the README against the region below), then assertions that every value
// its comments claim is what the code returns. No model, no API key: session.call is exactly the path an adapter
// takes when the model calls a tool.
import assert from "node:assert/strict";
// #region quickstart
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // defineTool({ name: "lookup_order", ... })

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

session.prompt("My order A-1001 arrived damaged.").toolNames; // ["load_skill"]   8 skills in the catalog
session.prompt().budget; // 450 / 8,000 tokens (ok)

await session.call("load_skill", { name: "refunds" }); // exactly what the model does
session.prompt().toolNames; // ["load_skill", "lookup_order", "issue_refund"]
await session.call("search_docs", { query: "damage" }); // refused: "search_docs is not available. Load the docs skill first."
// #endregion

// The same steps on a fresh session, checked.
const check = skills.session();
assert.deepEqual(check.prompt("My order A-1001 arrived damaged.").toolNames, ["load_skill"]);
assert.equal(check.loadable.length, 8);
assert.equal(String(check.prompt().budget), "450 / 8,000 tokens (ok)");
await check.call("load_skill", { name: "refunds" });
assert.deepEqual(check.prompt().toolNames, ["load_skill", "lookup_order", "issue_refund"]);
const refused = await check.call("search_docs", { query: "damage" });
assert.equal(refused.refused, true);
assert.equal(refused.content, "search_docs is not available. Load the docs skill first.");
assert.deepEqual(session.prompt().toolNames, check.prompt().toolNames);

console.log(session.prompt().explain());
