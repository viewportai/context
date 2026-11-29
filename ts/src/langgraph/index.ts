/**
 * LangChain v1 / LangGraph adapter: a `createAgent` middleware, plus a reducer and a state field for custom graphs.
 *
 *     import { withSkills } from "@viewportai/context/langgraph";
 *     const agent = createAgent({ model, tools: [], middleware: [withSkills(skills)] });
 *
 * Loaded skills live in the private graph state key `_skills` (a `SessionState`), kept out of the agent's input and
 * output, so they survive checkpoints per `thread_id` and the agent's input cannot set them. Graph state can still be
 * written from outside (`updateState`, a server's thread state endpoint), so every entry read back is checked against
 * the grant, and code, trigger and router loads are checked as model loads: load `manual` skills from your own code
 * each turn. The per-conversation `Session` is rebuilt from that key and the messages on every model and tool call.
 *
 * @module
 */
import type { StructuredToolInterface } from "@langchain/core/tools";
import { tool as lcTool } from "@langchain/core/tools";
import { toJsonSchema } from "@langchain/core/utils/json_schema";
import { Command, ReducedValue, StateSchema } from "@langchain/langgraph";
import { createMiddleware, ToolMessage } from "langchain";
import { z } from "zod/v4";
import {
  type Session,
  type SessionState,
  type SessionStateEntry,
  type SkillRegistry,
  type Tool,
  type ToolContext,
  ToolNotLoaded,
} from "../index.js";

/**
 * The state key the middleware adds. Private (leading underscore): LangChain keeps it out of the agent's input and
 * output schemas, so a client of a deployed graph can never write it (a forged `skills` input would otherwise bind
 * tools of skills the model may not load). It is still checkpointed with the thread.
 */
export const SKILLS_KEY = "_skills";

/**
 * What a node writes to the skills state (the middleware's `_skills` key, or a custom graph's `skills` field): a whole `SessionState` (replaces the value; use it to seed a thread), or a
 * change relative to what the node read (merged, so parallel tool calls in one step compose).
 */
export type SkillsUpdate =
  | SessionState
  | {
      readonly added: readonly SessionStateEntry[];
      readonly removed: readonly string[];
      readonly called?: readonly string[];
      readonly registry?: string;
    };

/**
 * The reducer for the skills state (the middleware's `_skills` key, or a custom graph's `skills` field). A `SessionState` replaces the value; a change (`added`, `removed`, `called`)
 * applies to the current value, so two load_skill calls in one step both land, and an eviction removes exactly what
 * it evicted.
 *
 *     const State = new StateSchema({ messages: MessagesValue, skills: skillsField() });
 *     // With Annotation, give a default too (LangGraph stores the first write to an empty channel as is):
 *     skills: Annotation<SessionState, SkillsUpdate>({ reducer: skillsReducer, default: () => ({ v: 1, loaded: [] }) })
 */
export function skillsReducer(current: SessionState | undefined, update: SkillsUpdate | undefined): SessionState {
  if (update === undefined) return current ?? { v: 1, loaded: [] };
  if (!("added" in update)) return update;
  if (current?.v !== 1) current = undefined;
  const removed = new Set(update.removed);
  const loaded = (current?.loaded ?? []).filter((e) => !removed.has(e.name));
  const have = new Set(loaded.map((e) => e.name));
  for (const e of update.added) if (!have.has(e.name)) loaded.push(e);
  const called = [...new Set([...(current?.called ?? []), ...(update.called ?? [])])];
  const registry = update.registry ?? current?.registry;
  return { v: 1, ...(registry !== undefined && { registry }), loaded, ...(called.length > 0 && { called }) };
}

/**
 * The `skills` state field for a custom `StateSchema` graph, with {@link skillsReducer}.
 *
 *     const State = new StateSchema({ messages: MessagesValue, skills: skillsField() });
 */
export function skillsField(): ReducedValue<SessionState, SkillsUpdate | undefined> {
  // A default value matters: LangGraph stores the first write to an empty channel without calling the reducer.
  return new ReducedValue(
    z.custom<SessionState>().default((): SessionState => ({ v: 1, loaded: [] })),
    {
      inputSchema: z.custom<SkillsUpdate>().optional(),
      reducer: (current: SessionState, update: SkillsUpdate | undefined) => skillsReducer(current, update),
    },
  );
}

/**
 * The change from `before` to the session's current state, as a {@link SkillsUpdate}. Undefined when nothing
 * changed. Custom graph nodes return `{ skills: skillsDelta(before, session) }`.
 */
export function skillsDelta(before: SessionState, session: Session): SkillsUpdate | undefined {
  const after = session.state;
  const was = new Set(before.loaded.map((e) => e.name));
  const now = new Set(after.loaded.map((e) => e.name));
  const added = after.loaded.filter((e) => !was.has(e.name));
  const removed = before.loaded.filter((e) => !now.has(e.name)).map((e) => e.name);
  const oldCalls = new Set(before.called ?? []);
  const called = (after.called ?? []).filter((c) => !oldCalls.has(c));
  if (added.length === 0 && removed.length === 0 && called.length === 0) return undefined;
  return {
    added,
    removed,
    ...(called.length > 0 && { called }),
    ...(after.registry !== undefined && { registry: after.registry }),
  };
}

/**
 * The conversation's session, from graph state: the persisted skills state, then the messages replayed on top (model
 * loads are in the transcript). Use it in custom graph nodes. It reads the middleware's private `_skills` key when the
 * state has one, and otherwise a custom graph's own `skills` field. Keep that field out of your graph's input schema:
 * whatever can write it decides which skills are loaded.
 *
 *     const session = skillsSession(skills, state);
 *     const tools = session.prompt().toolNames;
 */
export function skillsSession(
  registry: SkillRegistry,
  state: {
    readonly _skills?: SessionState | undefined;
    readonly skills?: SessionState | undefined;
    readonly messages?: readonly unknown[];
  },
): Session {
  return sessionFrom(registry, state, SKILLS_KEY in state ? SKILLS_KEY : "skills");
}

/** The middleware's own path: only the private key, never a public field a client might be able to write. */
function sessionFrom(registry: SkillRegistry, state: { readonly messages?: readonly unknown[] }, key: string): Session {
  const saved = (state as Record<string, unknown>)[key] as SessionState | undefined;
  return registry.session({
    ...(saved?.v === 1 && { state: asModelLoads(saved) }),
    ...(state.messages && { messages: state.messages }),
  });
}

/**
 * Graph state can be written from outside the graph (LangGraph's `update_state`, or a server's thread state
 * endpoint), so code, trigger and router loads read back from it are checked as model loads: only skills the model
 * may load are restored, and a forged entry cannot open a gate. Input triggers replay from the messages and the router
 * runs again on each turn's input; load `manual` skills from your own code each turn, and a `tool_called` trigger
 * fires again on its next qualifying call.
 */
function asModelLoads(state: SessionState): SessionState {
  const gated = new Set(["manual", "trigger", "router"]);
  return { ...state, loaded: state.loaded.map((e) => (gated.has(e.via) ? { ...e, via: "model" } : e)) };
}

/**
 * The session a tool call runs in: graph state up to, not including, the AI message that made the call. Its
 * siblings (parallel calls) apply their own updates through the reducer, and the call itself is the live one.
 */
function callSession(registry: SkillRegistry, runtime: Runtime): Session {
  const state = (runtime.state ?? {}) as GraphState;
  const messages = state.messages ?? [];
  const id = runtime.toolCallId;
  const at = messages.findLastIndex((m) =>
    ((m as { tool_calls?: Array<{ id?: string }> }).tool_calls ?? []).some((c) => c.id === id),
  );
  return sessionFrom(registry, { ...state, messages: at >= 0 ? messages.slice(0, at) : messages }, SKILLS_KEY);
}

const NATIVE = Symbol.for("viewportai.context.langgraph.runtime");
const ORIGINAL = new WeakMap<Tool, StructuredToolInterface>();

interface Runtime {
  readonly state?: unknown;
  readonly toolCallId?: string;
  readonly signal?: AbortSignal;
}

interface GraphState {
  readonly skills?: SessionState | undefined;
  readonly messages?: readonly unknown[];
}

/** Options for {@link withSkills}. */
export interface LangGraphSkillsOptions {
  /** Middleware name, unique per agent. Default `ViewportSkills`. */
  name?: string;
}

/**
 * A LangChain v1 middleware that gives an agent skills:
 *
 * - registers load_skill and every registry tool (so the agent's tool node can run them; each call is checked by
 *   the conversation's session, so an unbound call is refused);
 * - adds a `skills` state key ({@link skillsReducer}) that load_skill updates with a `Command`;
 * - runs triggers and the router on the user's input before the agent starts (`beforeAgent`);
 * - on every model call, shows only bound tools and appends Context's system prompt (catalog, `always` skills,
 *   session-tier skills) to yours (`wrapModelCall`).
 *
 * It composes with other middleware: it only removes unbound registry tools from the request, and keeps every
 * other tool and your system prompt.
 *
 *     const agent = createAgent({ model, tools: [], middleware: [withSkills(skills)], checkpointer });
 *     await agent.invoke({ messages: [{ role: "user", content: "Refund A-1001" }] }, { configurable: { thread_id } });
 */
export function withSkills(registry: SkillRegistry, options: LangGraphSkillsOptions = {}) {
  const template = registry.session();
  const managed = new Set(template.tools.map((t) => t.name));
  const tools = template.tools.map((t) => {
    const own = registry.tools.get(t.name);
    return own ? registryTool(registry, t.name, own) : builtinTool(registry, t);
  });

  return createMiddleware({
    name: options.name ?? "ViewportSkills",
    stateSchema: new StateSchema({ [SKILLS_KEY]: skillsField() }),
    tools,
    beforeAgent: async (state) => {
      const s = state as GraphState;
      const input = lastHumanText(s.messages ?? []);
      if (input === undefined) return undefined;
      const session = sessionFrom(registry, s, SKILLS_KEY);
      const before = session.state;
      await session.prepare(input);
      const delta = skillsDelta(before, session);
      return delta ? ({ [SKILLS_KEY]: delta } as never) : undefined;
    },
    wrapModelCall: async (request, handler) => {
      const session = sessionFrom(registry, request.state as GraphState, SKILLS_KEY);
      const prompt = session.prompt(undefined, { messages: request.messages });
      const order = new Map(prompt.toolNames.map((n, i) => [n, i]));
      const byName = (t: unknown) => (t as { name?: string }).name ?? "";
      const others = request.tools.filter((t) => !managed.has(byName(t)));
      const ours = request.tools
        .filter((t) => order.has(byName(t)))
        .sort((a, b) => (order.get(byName(a)) as number) - (order.get(byName(b)) as number));
      const system = prompt.system;
      const systemPrompt = !system
        ? request.systemPrompt
        : request.systemPrompt
          ? `${request.systemPrompt}\n\n${system}`
          : system;
      return handler({ ...request, tools: [...others, ...ours], systemPrompt });
    },
  });
}

/**
 * Convert LangChain tools to core Tools for `loadSkills`. The middleware registers the original tool (its schema
 * and validation), and your tool receives the tool runtime (`state`, `toolCallId`, `config`) as usual.
 *
 *     const skills = await loadSkills("skills", { tools: coreTools([lookupOrder, issueRefund]) });
 */
export function coreTools(tools: readonly StructuredToolInterface[]): Tool[] {
  return tools.map((t) => {
    const core: Tool = {
      name: t.name,
      description: t.description,
      input_schema: toJsonSchema(t.schema as never) as Record<string, unknown>,
      execute: async (args: unknown, ctx?: ToolContext) => {
        const runtime = (ctx?.attributes as Record<symbol, unknown> | undefined)?.[NATIVE] as Runtime | undefined;
        const config = runtime ?? (ctx?.signal ? { signal: ctx.signal } : {});
        return await t.invoke(args as never, config as never);
      },
    } as Tool;
    ORIGINAL.set(core, t);
    return core;
  });
}

// ------------------------------------------------------------------------------------------------- internals

function context(runtime: Runtime): ToolContext {
  return {
    ...(runtime.toolCallId !== undefined && { callId: runtime.toolCallId }),
    ...(runtime.signal && { signal: runtime.signal }),
    attributes: { [NATIVE]: runtime } as unknown as Record<string, unknown>,
  };
}

/** The tool result, plus a `skills` update when the call changed the session (a load, or a `tool_called` trigger). */
function reply(
  name: string,
  runtime: Runtime,
  before: SessionState,
  session: Session,
  content: string,
  ok: boolean,
): Command | ToolMessage {
  const message = new ToolMessage({
    content,
    tool_call_id: runtime.toolCallId ?? "",
    name,
    ...(!ok && { status: "error" as const }),
  });
  const delta = skillsDelta(before, session);
  return delta ? new Command({ update: { [SKILLS_KEY]: delta, messages: [message] } }) : message;
}

function builtinTool(registry: SkillRegistry, t: Tool) {
  return lcTool(
    async (input: Record<string, unknown>, runtime: Runtime) => {
      const session = callSession(registry, runtime);
      const before = session.state;
      const r = await session.call(t.name, input, {
        ...(runtime.toolCallId !== undefined && { callId: runtime.toolCallId }),
        ...(runtime.signal && { signal: runtime.signal }),
      });
      return reply(t.name, runtime, before, session, r.content, r.ok);
    },
    { name: t.name, description: t.description ?? "", schema: t.input_schema as never },
  );
}

function registryTool(registry: SkillRegistry, name: string, own: Tool) {
  const original = ORIGINAL.get(own);
  const run = async (input: unknown, runtime: Runtime) => {
    const session = callSession(registry, runtime);
    const before = session.state;
    const tool = session.tools.find((x) => x.name === name) as Tool;
    let value: unknown;
    try {
      value = await tool.execute(input, context(runtime));
    } catch (err) {
      if (err instanceof ToolNotLoaded) return reply(name, runtime, before, session, err.message, false);
      throw err;
    }
    if (value instanceof ToolMessage || value instanceof Command) return value;
    if (!skillsDelta(before, session)) return value;
    return reply(name, runtime, before, session, typeof value === "string" ? value : JSON.stringify(value), true);
  };
  return lcTool(run as never, {
    name,
    description: original?.description ?? own.description ?? "",
    schema: (original?.schema ?? own.input_schema) as never,
  });
}

function lastHumanText(messages: readonly unknown[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as { type?: string; role?: string; content?: unknown; _getType?: () => string };
    const type = m.type ?? (typeof m._getType === "function" ? m._getType() : undefined) ?? m.role;
    if (type !== "human" && type !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      const text = m.content
        .filter((p): p is { type: "text"; text: string } => (p as { type?: string }).type === "text")
        .map((p) => p.text)
        .join("\n");
      return text || undefined;
    }
    return undefined;
  }
  return undefined;
}

export { ScriptedChatModel, scriptedModel } from "./testing.js";
