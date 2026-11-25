// The README quickstart, line for line (`make docs` checks that), with an assertion after each claimed value.
// No model, no API key: session.call is exactly the path an adapter takes when the model calls a tool.
import assert from "node:assert/strict";
import { loadSkills } from "@viewportai/context";
import { issueRefund, lookupOrder, searchDocs } from "./tools.ts"; // defineTool({ name: "lookup_order", ... })

const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund, searchDocs], budget: 8_000 });
const session = skills.session();

session.prompt("My order A-1001 arrived damaged.").toolNames; // ["load_skill"]   8 skills in the catalog
assert.deepEqual(session.prompt("My order A-1001 arrived damaged.").toolNames, ["load_skill"]);
assert.equal(session.loadable.length, 8);
session.prompt().budget; // 450 / 8,000 tokens (ok)
assert.equal(String(session.prompt().budget), "450 / 8,000 tokens (ok)");

await session.call("load_skill", { name: "refunds" }); // exactly what the model does
session.prompt().toolNames; // ["load_skill", "lookup_order", "issue_refund"]
assert.deepEqual(session.prompt().toolNames, ["load_skill", "lookup_order", "issue_refund"]);
await session.call("search_docs", { query: "damage" }); // refused: "search_docs is not available. Load the docs skill first."
const refused = await session.call("search_docs", { query: "damage" });
assert.equal(refused.refused, true);
assert.equal(refused.content, "search_docs is not available. Load the docs skill first.");

console.log(session.prompt().explain());
