// Your own Messages API loop. `fakeClient` stands in for `new Anthropic().messages` so this runs with no key.
import assert from "node:assert/strict";
import { loadSkills } from "@viewportai/context";
import { withSkills } from "@viewportai/context/anthropic";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// Stands in for `new Anthropic().messages`: replays three replies and records each request.
const requests: Array<{ tools: Array<{ name: string; defer_loading?: true }> }> = [];
const replies = [
  {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "tu_1", name: "load_skill", input: { name: "refunds" } }],
  },
  {
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: "tu_2", name: "lookup_order", input: { order_id: "A-1001" } }],
  },
  { stop_reason: "end_turn", content: [{ type: "text", text: "Refunded." }] },
];
const fakeClient = {
  async create(req: (typeof requests)[number]) {
    requests.push(req);
    return replies[requests.length - 1] ?? replies[2];
  },
};

// #region agent
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const ctx = withSkills(skills); // expose "deferred": the tools array and the cached prefix never change

const messages: unknown[] = [{ role: "user", content: "My order A-1001 arrived damaged." }];
for (;;) {
  const res = await fakeClient.create({ model: "claude-sonnet-5", max_tokens: 1024, ...(await ctx.request(messages)) });
  messages.push({ role: "assistant", content: res.content });
  if (res.stop_reason !== "tool_use") break;
  messages.push({ role: "user", content: await ctx.toolResults(messages) });
}
// #endregion

const declared = requests[0]?.tools.map((t) => `${t.name}${t.defer_loading ? " (deferred)" : ""}`);
console.log(declared);
assert.deepEqual(requests[2]?.tools, requests[0]?.tools); // loading a skill did not change the tools array
assert.deepEqual((await ctx.session(messages)).loadedNames, ["support-voice", "refunds"]);
