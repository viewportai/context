// Testing an agent's context the way you test the rest of your code: a scripted model, deterministic counters, and
// assertions on loads, refusals, budgets and cache behaviour. In vitest, `expect.extend(contextMatchers)` adds
// `toHaveLoaded`, `toBeWithinBudget` and `toInvalidateCacheAtMost`; this file uses plain asserts so it runs anywhere.
import assert from "node:assert/strict";
import { call, fakeSkills, fakeTool, load, say, script, wordCounter } from "@viewportai/context/testing";

// #region test
const skills = fakeSkills(
  {
    refunds: { description: "Refund orders.", tools: ["issue_refund"], body: "Refund only looked-up orders." },
    docs: { description: "Search help.", tools: ["search_docs"], body: "Cite the article." },
  },
  { tools: [fakeTool("issue_refund"), fakeTool("search_docs")], counter: wordCounter(), budget: 200 },
);

const run = await script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done.")).run(
  skills.session(),
  "Refund A-1001",
);

assert.deepEqual(run.session.loadedNames, ["refunds"]); // the model loaded exactly one skill
assert.equal(run.results[1]?.ok, true); // and its tool ran
assert.equal((await run.session.call("search_docs", { query: "x" })).refused, true); // docs was never loaded
assert.equal(run.session.prompt().budget.ok, true); // every request fit
assert.equal(run.cacheInvalidationsFor("anthropic"), 0); // loading never broke the cached prefix
assert.ok(run.session.prompt("hi").sharesPrefixWith(run.session.prompt("bye"))); // the input is not in the prefix
// #endregion

console.log(run.session.prompt().explain());
