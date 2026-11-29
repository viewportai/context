/**
 * Claude Agent SDK adapter (`@anthropic-ai/claude-agent-sdk` 0.3+). One conversation, one `withSkills(...)`:
 *
 *     import { query } from "@anthropic-ai/claude-agent-sdk";
 *     import { withSkills } from "@viewportai/context/claude-agent-sdk";
 *
 *     const ctx = withSkills(skills);
 *     const q = ctx.attach(query({ prompt: "My order A-1001 arrived damaged.", options: { ...ctx.options } }));
 *     for await (const message of q) console.log(message);
 *
 * How binding works here: load_skill (and search_skills / read_skill_resource) live on an in-process MCP server
 * named `skills`. Each skill's tools live on their own server, `skill-<name>`. `attach()` disables every skill
 * server the session has not loaded, and load_skill enables the servers of what it loads (`toggleMcpServer`), so
 * Claude Code only offers loaded tools. A `PreToolUse` hook denies any call to a skill tool that is not bound, and
 * every handler runs through the session's guard, so binding holds even before `attach()` or when a host
 * pre-approves `mcp__*` tools. Other tools (Claude Code's own, your MCP servers) are never touched.
 *
 * @module
 */
import {
  createSdkMcpServer,
  type HookCallbackMatcher,
  type HookEvent,
  type McpSdkServerConfigWithInstance,
  type Options,
  type PreToolUseHookInput,
  type SyncHookJSONOutput,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { skillBlock } from "../builtins.js";
import { Session, type SessionState, type SkillRegistry, type Tool, type ToolResult } from "../index.js";

/** Options for {@link withSkills}. */
export interface ClaudeSkillsOptions {
  /** Resume a conversation: a saved `SessionState` or a live `Session` of this registry. Default: a new session. */
  session?: Session | SessionState;
  /**
   * Your own system prompt. Context's system prompt (catalog, `always` skills) is appended to it. Default: the
   * `claude_code` preset with Context's prompt appended.
   */
  systemPrompt?: Options["systemPrompt"];
  /** Your own hooks. Context's `PreToolUse` matcher is added after yours. */
  hooks?: Options["hooks"];
  /** Name of the server that serves load_skill. Default `skills`. */
  serverName?: string;
}

/** The slice of a running `Query` the adapter needs. */
export interface ToggleableQuery {
  toggleMcpServer(serverName: string, enabled: boolean): Promise<void>;
}

/** What {@link withSkills} returns. */
export interface ClaudeSkills {
  /** The conversation's session. Save `ctx.session.state` to resume later with `withSkills(skills, { session })`. */
  readonly session: Session;
  /** Spread into `query({ options })`: `mcpServers`, `hooks` and `systemPrompt`. Merge your own fields around it. */
  readonly options: Pick<Options, "mcpServers" | "hooks" | "systemPrompt">;
  /** Server name per skill (`skill-<name>`), for `allowedTools` patterns or logs. */
  readonly servers: ReadonlyMap<string, string>;
  /**
   * Hand the running query to the adapter: disables skill servers that are not loaded and lets load_skill enable
   * the servers it needs. Returns the query, so it wraps the `query()` call.
   */
  attach<Q extends ToggleableQuery>(query: Q): Q;
  /** Re-sync server toggles after you load or unload skills from code (`ctx.session.load(...)`). */
  refresh(): Promise<void>;
  /** Settles once every server toggle requested so far has finished (useful in tests and before saving state). */
  settled(): Promise<void>;
}

/**
 * Bind a registry to one Claude Agent SDK conversation. Create one per conversation: the returned options carry
 * that conversation's session (the registry itself stays shared).
 */
export function withSkills(registry: SkillRegistry, options: ClaudeSkillsOptions = {}): ClaudeSkills {
  const session = sessionFor(registry, options.session);
  const loadServer = options.serverName ?? "skills";
  const servers = new Map<string, string>();
  // Only skills this session may load get a server: a skill outside `allow` is never registered with the SDK.
  for (const name of session.granted) {
    if (registry.get(name).tools.length > 0) servers.set(name, `skill-${name}`);
  }
  if ([...servers.values()].includes(loadServer)) {
    throw new TypeError(`withSkills: serverName "${loadServer}" collides with a skill server. Pick another name.`);
  }

  let query: ToggleableQuery | undefined;
  const enabled = new Map<string, boolean>();
  let pending: Promise<void> = Promise.resolve();
  /** Toggle each skill server to match the session, in order, skipping no-ops. */
  const sync = () => {
    if (!query) return;
    const q = query;
    for (const [skill, server] of servers) {
      const want = session.has(skill);
      if (enabled.get(server) === want) continue;
      enabled.set(server, want);
      pending = pending.then(() => q.toggleMcpServer(server, want)).catch(() => undefined);
    }
  };

  const mcpServers: Record<string, McpSdkServerConfigWithInstance> = {};
  // The always-on server: built-ins plus every ambient tool (callable from the start, even if a skill also binds it).
  const ambient = new Set(registry.ambient);
  const builtins = session.tools.filter(
    (t) => !registry.tools.has(t.name) || ambient.has(t.name) || registry.ownersOf(t.name).length === 0,
  );
  mcpServers[loadServer] = createSdkMcpServer({
    name: loadServer,
    alwaysLoad: true,
    tools: builtins.map((t) => mcpTool(t, session, sync)),
  });
  for (const [skill, server] of servers) {
    const tools = registry.get(skill).tools.map((n) => session.tools.find((t) => t.name === n) as Tool);
    mcpServers[server] = createSdkMcpServer({ name: server, tools: tools.map((t) => mcpTool(t, session, sync)) });
  }

  const serverToSkill = new Map([...servers].map(([skill, server]) => [server, skill]));
  const guard: HookCallbackMatcher = {
    hooks: [
      async (input): Promise<SyncHookJSONOutput> => {
        const pre = input as PreToolUseHookInput;
        // Trust only in-process servers this host registered (`source: "sdk"`), never a configured server's name.
        if (pre.hook_event_name !== "PreToolUse" || pre.mcp_server?.source !== "sdk") return {};
        const skill = serverToSkill.get(pre.mcp_server.name);
        if (skill === undefined) return {};
        const tool = pre.tool_name.slice(`mcp__${pre.mcp_server.name}__`.length);
        const reason = session.refusal(tool);
        if (reason === undefined && session.isBound(tool)) return {};
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason: reason ?? `${tool} cannot be used in this session.`,
          },
        };
      },
    ],
  };
  const hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>> = { ...options.hooks };
  hooks.PreToolUse = [...(options.hooks?.PreToolUse ?? []), guard];

  return {
    session,
    servers,
    options: { mcpServers, hooks, systemPrompt: systemPrompt(options.systemPrompt, session.prompt().system) },
    attach(q) {
      query = q;
      sync();
      return q;
    },
    refresh() {
      sync();
      return pending;
    },
    settled: () => pending,
  };
}

// ------------------------------------------------------------------------------------------------- internals

function sessionFor(registry: SkillRegistry, given: Session | SessionState | undefined): Session {
  if (given === undefined) return registry.session();
  // A live session (with or without per-session overrides, which give it a configured copy of the registry).
  if (given instanceof Session) return given;
  return registry.session({ state: given });
}

/** A core tool as an SDK MCP tool whose handler is `session.call`. */
type McpTool = NonNullable<Parameters<typeof createSdkMcpServer>[0]["tools"]>[number];

function mcpTool(t: Tool, session: Session, sync: () => void): McpTool {
  return {
    name: t.name,
    description: t.description ?? "",
    inputSchema: shapeOf(t),
    handler: async (args: Record<string, unknown>) => {
      const before = new Set(session.loadedNames);
      const r = await session.call(t.name, args);
      const added = session.loadedNames.filter((n) => !before.has(n));
      if (added.length > 0 || [...before].some((n) => !session.has(n))) {
        // Any change to what is loaded (a load_skill, an eviction, a tool_called trigger) re-syncs the servers.
        // Claude Code builds no Context prompt per step and reports no message boundary, so open the next step here.
        // A same-message call is then held back only by the new tools' server being disabled until the toggle below
        // completes (not verified against the live SDK; see SECURITY.md).
        session.nextStep();
        sync();
      }
      // A trigger load has no load_skill result to carry its instructions, and Claude Code's system prompt is fixed
      // for the query, so they arrive in the result of the call that fired the trigger.
      const instructions = r.load === undefined ? added.map((n) => skillBlock(session.registry.get(n))) : [];
      return toCallToolResult(
        instructions.length > 0 ? { ...r, content: [r.content, ...instructions].join("\n\n") } : r,
      );
    },
  } as McpTool;
}

function toCallToolResult(r: ToolResult) {
  return { content: [{ type: "text" as const, text: r.content }], ...(!r.ok && { isError: true }) };
}

/** The SDK takes a zod object shape; convert the tool's JSON Schema once. */
function shapeOf(t: Tool): z.ZodRawShape {
  const schema = z.fromJSONSchema(t.input_schema as Parameters<typeof z.fromJSONSchema>[0]);
  if (!(schema instanceof z.ZodObject)) {
    throw new TypeError(`withSkills: tool "${t.name}" input_schema must be an object schema for MCP.`);
  }
  return schema.shape;
}

function systemPrompt(user: Options["systemPrompt"], system: string): Options["systemPrompt"] {
  if (!system) return user;
  if (user === undefined) return { type: "preset", preset: "claude_code", append: system };
  if (typeof user === "string") return `${user}\n\n${system}`;
  if (Array.isArray(user)) return [...user, system];
  if (user.type === "preset") return { ...user, append: user.append ? `${user.append}\n\n${system}` : system };
  const prompt = user.prompt;
  return { ...user, prompt: Array.isArray(prompt) ? [...prompt, system] : `${prompt}\n\n${system}` };
}
