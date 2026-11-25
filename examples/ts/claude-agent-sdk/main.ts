// Claude Agent SDK: in-process MCP servers, one per skill, enabled as skills load. A real run needs Claude Code and a
// key, so this example drives the same servers through an in-memory MCP client, the way Claude Code would.
import assert from "node:assert/strict";
import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { loadSkills } from "@viewportai/context";
import { withSkills } from "@viewportai/context/claude-agent-sdk";
import { issueRefund, lookupOrder, searchDocs } from "../quickstart/tools.ts";

// #region agent
const skills = await loadSkills("../quickstart/skills", { tools: [lookupOrder, issueRefund, searchDocs] });
const ctx = withSkills(skills); // one per conversation
// With a key: const q = ctx.attach(query({ prompt, options: { ...ctx.options } }));
const toggles: string[] = [];
ctx.attach({ toggleMcpServer: async (name: string, on: boolean) => void toggles.push(`${name}=${on}`) });
// #endregion

const [a, b] = InMemoryTransport.createLinkedPair();
const server = ctx.options.mcpServers?.skills as McpSdkServerConfigWithInstance;
await server.instance.connect(b);
const client = new Client({ name: "example", version: "1.0.0" });
await client.connect(a);
await client.callTool({ name: "load_skill", arguments: { name: "refunds" } });
await ctx.settled();

console.log(toggles);
assert.ok(toggles.includes("skill-refunds=false") && toggles.at(-1) === "skill-refunds=true");
assert.deepEqual(ctx.session.loadedNames, ["support-voice", "refunds"]);
await client.close();
