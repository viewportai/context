// Stable tool names, tool order and catalog: what keeps a provider's prompt cache warm as skills load, and how the
// catalog behaves as it grows. No model, no API key.
import assert from "node:assert/strict";
import { loadSkills } from "@viewportai/context";
import { call, load, say, script } from "@viewportai/context/testing";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const names = (tools: Array<{ name: string; defer_loading?: true }>) =>
  tools.map((t) => (t.defer_loading ? `${t.name} (deferred)` : t.name));

// #region bound
// expose "bound": only bound tools are sent, appended in load order, so earlier tools never move.
const bound = skills.configure({ expose: "bound" }).session();
await bound.call("load_skill", { name: "docs" });
await bound.call("load_skill", { name: "refunds" });
console.log(bound.prompt().toolNames); // ["load_skill", "search_docs", "lookup_order", "issue_refund"]
// #endregion
assert.deepEqual(bound.prompt().toolNames, ["load_skill", "search_docs", "lookup_order", "issue_refund"]);

// #region deferred
// expose "deferred" (the Anthropic default): every bindable tool is declared up front with defer_loading, and
// load_skill's result surfaces the loaded ones, so the tools array is byte-identical before and after a load.
const deferred = skills.session();
const before = deferred.prompt().render<{ tools: Array<{ name: string; defer_loading?: true }> }>("anthropic");
await deferred.call("load_skill", { name: "refunds" });
const after = deferred.prompt().render<{ tools: Array<{ name: string; defer_loading?: true }> }>("anthropic");
console.log(names(after.tools)); // ["load_skill", "issue_refund (deferred)", "lookup_order (deferred)", "search_docs (deferred)"]
// #endregion
assert.deepEqual(after.tools, before.tools);
assert.deepEqual(names(after.tools), [
  "load_skill",
  "issue_refund (deferred)",
  "lookup_order (deferred)",
  "search_docs (deferred)",
]);

// #region invalidations
// Count prefix breaks over a scripted conversation, per provider, the way a unit test would.
const run = await script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Done.")).run(
  skills.session(),
);
console.log(run.cacheInvalidationsFor("anthropic")); // 0 under deferred
console.log(skills.configure({ expose: "bound" }).session().prompt().sharesPrefixWith(skills.session().prompt())); // true: the system prompt does not depend on expose
// #endregion
assert.equal(run.cacheInvalidationsFor("anthropic"), 0);

// #region catalog
// The catalog lists loadable skills sorted by name, so its bytes depend only on the registry. Above catalog_limit
// it switches to search mode: a search_skills tool replaces the enum.
const catalog = skills
  .session()
  .prompt()
  .sections.find((s) => s.id === "catalog");
console.log(catalog?.text.split("\n")[1]); // <skill name="accounts">Sign-in problems, ...</skill>
const searching = skills.configure({ catalogLimit: 4 }).session();
console.log(searching.prompt().toolNames); // ["load_skill", "search_skills"]
const found = await searching.call("search_skills", { query: "refund damaged order" });
console.log(found.content.split("\n")[0]);
// #endregion
assert.match(catalog?.text.split("\n")[1] ?? "", /^<skill name="accounts">/);
assert.deepEqual(searching.prompt().toolNames, ["load_skill", "search_skills"]);
assert.match(found.content, /refunds/);
