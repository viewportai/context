import type { HookCallbackMatcher, McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { trace } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { withSkills } from "../../src/claude-agent-sdk/index.js";
import { spiedSupport, support } from "./fixtures.js";

/** A real MCP client connected in memory to one of the adapter's in-process servers. */
async function connect(server: unknown) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  await (server as McpSdkServerConfigWithInstance).instance.connect(b);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(a);
  return client;
}

/** A stand-in for the running Query: records server toggles. */
const fakeQuery = () => {
  const toggles: Array<[string, boolean]> = [];
  return { toggles, toggleMcpServer: async (name: string, on: boolean) => void toggles.push([name, on]) };
};

const text = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0] as { text: string }).text;

const preToolUse = (hooks: HookCallbackMatcher[] | undefined, tool: string, server: string, source = "sdk") =>
  Promise.all(
    (hooks ?? []).flatMap((m) =>
      m.hooks.map((h) =>
        h(
          {
            hook_event_name: "PreToolUse",
            tool_name: `mcp__${server}__${tool}`,
            tool_input: {},
            tool_use_id: "t1",
            mcp_server: { name: server, source },
            session_id: "s",
            transcript_path: "",
            cwd: "",
          } as never,
          "t1",
          { signal: new AbortController().signal },
        ),
      ),
    ),
  );

describe("claude-agent-sdk: withSkills", () => {
  it("serves load_skill on its own server and each skill's tools on theirs", async () => {
    const ctx = withSkills(support());
    expect(Object.keys(ctx.options.mcpServers ?? {})).toEqual(["skills", "skill-docs", "skill-refunds"]);
    const skills = await connect(ctx.options.mcpServers?.skills);
    expect((await skills.listTools()).tools.map((t) => t.name)).toEqual(["load_skill"]);
    const refunds = await connect(ctx.options.mcpServers?.["skill-refunds"]);
    const listed = (await refunds.listTools()).tools;
    expect(listed.map((t) => t.name)).toEqual(["lookup_order", "issue_refund"]);
    expect(listed[0]?.inputSchema.required).toEqual(["order_id"]);
  });

  it("enables a skill's server only after load_skill", async () => {
    const ctx = withSkills(support());
    const q = ctx.attach(fakeQuery());
    await ctx.settled();
    expect(q.toggles).toEqual([
      ["skill-docs", false],
      ["skill-refunds", false],
    ]);
    const skills = await connect(ctx.options.mcpServers?.skills);
    const r = await skills.callTool({ name: "load_skill", arguments: { name: "refunds" } });
    expect(text(r)).toContain('<skill_content name="refunds">');
    await ctx.settled();
    expect(q.toggles.at(-1)).toEqual(["skill-refunds", true]);
    expect(ctx.session.loadedNames).toEqual(["refunds"]);
  });

  it("refuses an unbound call in the handler and in the PreToolUse hook, never running the tool", async () => {
    const { registry: reg, runs } = spiedSupport();
    const ctx = withSkills(reg);
    const refunds = await connect(ctx.options.mcpServers?.["skill-refunds"]);
    const r = await refunds.callTool({ name: "issue_refund", arguments: { order_id: "A-1001", amount: 5 } });
    expect(r.isError).toBe(true);
    expect(text(r)).toBe("issue_refund is not available. Load the refunds skill first.");
    expect(runs.count).toBe(0);

    const [deny] = await preToolUse(ctx.options.hooks?.PreToolUse, "issue_refund", "skill-refunds");
    expect(deny).toEqual({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: "issue_refund is not available. Load the refunds skill first.",
      },
    });
    ctx.session.load("refunds");
    expect(await preToolUse(ctx.options.hooks?.PreToolUse, "issue_refund", "skill-refunds")).toEqual([{}]);
  });

  it("leaves other tools alone, including a configured server that reuses a skill server's name", async () => {
    const ctx = withSkills(support());
    expect(await preToolUse(ctx.options.hooks?.PreToolUse, "issue_refund", "skill-refunds", "project")).toEqual([{}]);
    expect(await preToolUse(ctx.options.hooks?.PreToolUse, "Bash", "other")).toEqual([{}]);
  });

  it("emits skill_load into a core trace() scope", async () => {
    const ctx = withSkills(support());
    const skills = await connect(ctx.options.mcpServers?.skills);
    const { events } = await trace(() => skills.callTool({ name: "load_skill", arguments: { name: "refunds" } }));
    expect(events.find((e) => e.type === "skill_load")).toMatchObject({ skill: "refunds", via: "model" });
  });

  it("appends Context's system prompt to the preset or to yours, and composes hooks", async () => {
    expect(withSkills(support()).options.systemPrompt).toMatchObject({ type: "preset", preset: "claude_code" });
    const mine = withSkills(support(), { systemPrompt: "Mine." }).options.systemPrompt as string;
    expect(mine.startsWith("Mine.\n\n")).toBe(true);
    expect(mine).toContain("<available_skills>");
    const own: HookCallbackMatcher = { matcher: "Bash", hooks: [async () => ({})] };
    const ctx = withSkills(support(), { hooks: { PreToolUse: [own], Stop: [own] } });
    expect(ctx.options.hooks?.PreToolUse?.[0]).toBe(own);
    expect(ctx.options.hooks?.PreToolUse).toHaveLength(2);
    expect(ctx.options.hooks?.Stop).toEqual([own]);
  });

  it("resumes from saved state and re-syncs after code loads", async () => {
    const first = withSkills(support());
    first.session.load("docs");
    const ctx = withSkills(support(), { session: first.session.state });
    const q = ctx.attach(fakeQuery());
    await ctx.settled();
    expect(q.toggles).toEqual([
      ["skill-docs", true],
      ["skill-refunds", false],
    ]);
    ctx.session.unload("docs");
    ctx.session.load("refunds");
    await ctx.refresh();
    expect(q.toggles.slice(2)).toEqual([
      ["skill-docs", false],
      ["skill-refunds", true],
    ]);
  });

  it("accepts a live session created with per-session overrides", () => {
    const reg = support();
    const session = reg.session({ budget: 4_000 });
    expect(withSkills(reg, { session }).session).toBe(session);
  });
});

describe("the grant", () => {
  it("registers servers only for granted skills and never names a hidden one in a denial", async () => {
    const { fakeSkills, fakeTool } = await import("../../src/testing/index.js");
    const reg = fakeSkills(
      {
        public: { description: "Public.", tools: ["pub_tool", "shared"] },
        admin: { description: "Admin.", tools: ["admin_wipe", "shared"] },
      },
      { tools: ["pub_tool", "shared", "admin_wipe"].map((n) => fakeTool(n)), allow: ["public"] },
    );
    const ctx = withSkills(reg);
    expect([...ctx.servers.keys()]).toEqual(["public"]);
    expect(Object.keys(ctx.options.mcpServers ?? {})).not.toContain("skill-admin");
    const [deny] = await preToolUse(ctx.options.hooks?.PreToolUse, "shared", "skill-public");
    expect(JSON.stringify(deny)).toContain("shared is not available. Load the public skill first.");
    expect(JSON.stringify(deny)).not.toContain("admin");
  });
});

describe("tool_called triggers", () => {
  it("enables a trigger-loaded skill's server and delivers its instructions in the triggering call", async () => {
    const { fakeSkills } = await import("../../src/testing/index.js");
    const reg = fakeSkills(
      {
        verify: { description: "Verify.", tools: ["verify_identity"] },
        account: {
          description: "Account changes.",
          body: "Only change the email after verification.",
          tools: ["change_email"],
          loading: "trigger",
          triggers: [{ tool_called: "verify_identity", result: { verified: true } }],
        },
      },
      {
        tools: [
          { name: "verify_identity", input_schema: { type: "object" }, execute: async () => ({ verified: true }) },
          { name: "change_email", input_schema: { type: "object" }, execute: async () => "changed" },
        ],
      },
    );
    const ctx = withSkills(reg);
    const q = ctx.attach(fakeQuery());
    ctx.session.load("verify");
    await ctx.refresh();
    const server = await connect(ctx.options.mcpServers?.["skill-verify"]);
    const r = await server.callTool({ name: "verify_identity", arguments: {} });
    expect(text(r)).toContain('<skill_content name="account">');
    expect(text(r)).toContain("Only change the email after verification.");
    await ctx.settled();
    expect(q.toggles.at(-1)).toEqual(["skill-account", true]);
  });
});

describe("ambient tools", () => {
  it("serves ambient tools on the always-on server", async () => {
    const { fakeSkills, fakeTool } = await import("../../src/testing/index.js");
    const reg = fakeSkills(
      { a: { description: "A.", tools: ["t"] } },
      { tools: [fakeTool("t"), fakeTool("get_time")], ambient: ["get_time"] },
    );
    const ctx = withSkills(reg);
    const skills = await connect(ctx.options.mcpServers?.skills);
    const listed = (await skills.listTools()).tools.map((t) => t.name);
    expect(listed).toContain("get_time");
  });
});

describe("ambient tools a skill also binds", () => {
  it("serves them on the always-on server from the start", async () => {
    const { fakeSkills, fakeTool } = await import("../../src/testing/index.js");
    const reg = fakeSkills(
      { a: { description: "A.", tools: ["lookup_order"] } },
      {
        tools: [fakeTool("lookup_order")],
        ambient: ["lookup_order"],
      },
    );
    const ctx = withSkills(reg);
    const skills = await connect(ctx.options.mcpServers?.skills);
    expect((await skills.listTools()).tools.map((t) => t.name)).toContain("lookup_order");
  });
});
