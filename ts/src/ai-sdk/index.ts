/**
 * Vercel AI SDK adapter (`ai` 7, also 6): spread `withSkills(skills)` into `generateText`, `streamText` or
 * `new ToolLoopAgent(...)`.
 *
 *     import { withSkills } from "@viewportai/context/ai-sdk";
 *     const result = await generateText({ model, prompt, stopWhen: isStepCount(10), ...withSkills(skills) });
 *
 * The registry is shared; the per-conversation `Session` is rebuilt on every step from the step's messages (the
 * transcript is the state), so one spread serves every user and concurrent runs never share a session.
 *
 * @module
 */
import {
  type Tool as AiTool,
  asSchema,
  type Instructions,
  jsonSchema,
  type ModelMessage,
  type PrepareStepFunction,
  type SystemModelMessage,
  type ToolExecutionOptions,
  type ToolSet,
  tool,
} from "ai";
import type { Session, SessionState, SkillRegistry, Tool, ToolContext, ToolResult } from "../index.js";

/** Options for {@link withSkills}. */
export interface AiSdkSkillsOptions {
  /** Your own `prepareStep`. It runs after Context's; see {@link withSkills} for how results merge. */
  prepareStep?: PrepareStepFunction<ToolSet>;
  /**
   * Extra AI SDK tools that are always active (tools you do not put in the registry). They are added to `tools`
   * and to every step's `activeTools`.
   */
  tools?: ToolSet;
  /**
   * How tools reach the model. `bound` (what `auto` means here, works with every provider): only bound tools are
   * active. `deferred` (`@ai-sdk/anthropic` only): every bindable tool is declared with Anthropic `defer_loading` and
   * load_skill results carry `tool_reference` parts, so the tool list and the cached prefix never change. Default:
   * the registry's `expose`.
   */
  expose?: "auto" | "bound" | "deferred" | "allowed";
  /**
   * Skills loaded outside the transcript (code loads, an earlier router pick) for this run, read from the run's
   * `runtimeContext`. Model loads never need it: they are replayed from the messages.
   */
  stateFrom?: (runtimeContext: Record<string, unknown>) => SessionState | undefined;
}

/** What {@link withSkills} returns: spread it into `generateText`, `streamText` or a `ToolLoopAgent`. */
export interface AiSdkSkills {
  /** load_skill plus every registry tool (each runs through the conversation's session and its guard). */
  readonly tools: ToolSet;
  /** The tools active before the first step (prepareStep sets them per step). */
  readonly activeTools: string[];
  /** Rebuilds the session from the step's messages and returns `activeTools` and `instructions`. */
  readonly prepareStep: PrepareStepFunction<ToolSet>;
}

const NATIVE = Symbol.for("viewportai.context.ai-sdk.options");
const ORIGINAL = new WeakMap<Tool, AiTool>();

/**
 * Turn a registry into the AI SDK's composition unit: `{ tools, activeTools, prepareStep }`.
 *
 * - `tools` holds load_skill and every registry tool. Each call runs through the conversation's `Session` (found by
 *   the step's messages), so an unbound call is refused by the guard even when a provider ignores `activeTools`.
 * - `prepareStep` rebuilds the session from the step's messages, runs triggers and the router on the latest user
 *   input (first step only), then returns `activeTools` and `toolOrder` (the bound tools, in Context's stable
 *   order, so the provider's cached prefix only grows) and `instructions` (your instructions,
 *   then Context's system prompt: catalog, `always` skills, session-tier skills). It then calls your
 *   `prepareStep` and merges: `activeTools` by intersection, `instructions` yours then Context's, every other field
 *   yours.
 *
 *     const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund] });
 *     const agent = new ToolLoopAgent({ model, instructions: "You are support.", ...withSkills(skills) });
 *     const { text } = await agent.generate({ prompt: "My order A-1001 arrived damaged." });
 */
export function withSkills(registry: SkillRegistry, options: AiSdkSkillsOptions = {}): AiSdkSkills {
  const expose = resolveExpose(options.expose ?? registry.options.expose);
  const sessions = new SessionCache(registry);
  const template = registry.session();
  const extra = options.tools ?? {};
  const extraNames = Object.keys(extra);
  for (const name of extraNames) {
    if (template.tools.some((t) => t.name === name)) {
      throw new TypeError(`withSkills: tool "${name}" is both in the registry and in options.tools. Pass it once.`);
    }
  }

  const tools: ToolSet = { ...extra };
  // Under `deferred`, everything a fresh session cannot call yet is declared deferred.
  const eager = new Set(template.visibleToolNames);
  for (const t of template.tools) {
    const own = registry.tools.get(t.name);
    tools[t.name] = own
      ? registryTool(t.name, own, sessions, expose === "deferred" && !eager.has(t.name))
      : builtinTool(t, sessions, expose);
  }
  // Deferred: one stable declaration order for every step, eager tools first (as the Anthropic renderer does).
  const declared = [
    ...template.visibleToolNames,
    ...template.tools
      .map((t) => t.name)
      .filter((n) => !eager.has(n))
      .sort(),
  ];

  /** Active tools in Context's stable order (built-ins, ambient, bound in load order), then the extra tools. */
  const activeFor = (session: Session): string[] => [
    ...(expose === "deferred" ? declared : session.visibleToolNames),
    ...extraNames,
  ];

  const prepareStep: PrepareStepFunction<ToolSet> = async (step) => {
    const runtime = (step.runtimeContext ?? {}) as Record<string, unknown>;
    const session = sessions.start(step.messages, step.initialMessages, options.stateFrom?.(runtime));
    if (step.stepNumber === 0) {
      const input = lastUserText(step.messages);
      if (input !== undefined) await session.prepare(input);
      sessions.remember(step.initialMessages, session);
    }
    const prompt = session.prompt(undefined, { messages: step.messages });
    const active = activeFor(session);
    const ours = {
      activeTools: active,
      toolOrder: active,
      instructions: withSystem(step.initialInstructions, prompt.system),
    };
    const theirs = await options.prepareStep?.(step);
    if (!theirs) return ours;
    return {
      ...theirs,
      activeTools: theirs.activeTools
        ? ours.activeTools.filter((n) => (theirs.activeTools as readonly string[]).includes(n))
        : ours.activeTools,
      instructions:
        theirs.instructions !== undefined ? withSystem(theirs.instructions, prompt.system) : ours.instructions,
    };
  };

  return { tools, activeTools: activeFor(template), prepareStep };
}

/**
 * Convert AI SDK tools (a record keyed by wire name, the AI SDK convention) to core Tools for `loadSkills`. Each
 * keeps its AI SDK definition: `withSkills` declares the original (schema with validation, `toModelOutput`,
 * provider options) and passes the original call options (`toolCallId`, `messages`, `context`, `abortSignal`)
 * through to your `execute`. Async because AI SDK schemas may resolve their JSON Schema lazily.
 *
 *     const skills = await loadSkills("skills", { tools: await coreTools({ lookup_order: tool({ ... }) }) });
 */
export async function coreTools(tools: ToolSet): Promise<Tool[]> {
  const out: Tool[] = [];
  for (const [name, native] of Object.entries(tools)) {
    const execute = native.execute;
    if (typeof execute !== "function") {
      throw new TypeError(`coreTools: AI SDK tool "${name}" has no execute function; only executable tools can bind.`);
    }
    const schema = await asSchema(native.inputSchema).jsonSchema;
    const description = typeof native.description === "string" ? native.description : undefined;
    const core: Tool = {
      name,
      ...(description !== undefined && { description }),
      input_schema: schema as Record<string, unknown>,
      execute: async (args: unknown, ctx?: ToolContext) => {
        const given = (ctx?.attributes as Record<symbol, unknown> | undefined)?.[NATIVE] as
          | ToolExecutionOptions<unknown>
          | undefined;
        const opts: ToolExecutionOptions<unknown> = given ?? {
          toolCallId: ctx?.callId ?? "",
          messages: [],
          context: undefined,
          ...(ctx?.signal && { abortSignal: ctx.signal }),
        };
        return await (execute as (a: unknown, o: ToolExecutionOptions<unknown>) => unknown)(args, opts);
      },
    } as Tool;
    ORIGINAL.set(core, native);
    out.push(core);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------- internals

type Expose = "bound" | "deferred";

function resolveExpose(e: string): Expose {
  return e === "deferred" ? "deferred" : "bound";
}

/**
 * Finds the session of a running step from what a tool receives: the step's messages array (the same object the
 * SDK passes to every tool call of that step), or its last message (a `prepareStep` that rewrites `messages` makes a
 * copy, but keeps the message objects). A miss rebuilds the session from the messages.
 */
class SessionCache {
  readonly #byArray = new WeakMap<object, Session>();
  readonly #byLast = new WeakMap<object, Session>();
  readonly #byRun = new WeakMap<object, SessionState>();

  constructor(readonly registry: SkillRegistry) {}

  start(messages: ModelMessage[], initial: ModelMessage[], state: SessionState | undefined): Session {
    const carried = state ?? this.#byRun.get(initial);
    const session = this.registry.session({ ...(carried && { state: carried }), messages });
    this.#byArray.set(messages, session);
    const last = messages.at(-1);
    if (last && typeof last === "object") this.#byLast.set(last, session);
    return session;
  }

  /** Keep a run's non-transcript loads (router, triggers) for its later steps. */
  remember(initial: ModelMessage[], session: Session): void {
    this.#byRun.set(initial, session.state);
  }

  find(messages: ModelMessage[]): Session {
    const hit = this.#byArray.get(messages);
    if (hit) return hit;
    const last = messages.at(-1);
    const byLast = last && typeof last === "object" ? this.#byLast.get(last) : undefined;
    if (byLast) return byLast;
    const session = this.registry.session({ messages });
    this.#byArray.set(messages, session);
    return session;
  }
}

function toolIn(session: Session, name: string): Tool {
  return session.tools.find((t) => t.name === name) as Tool;
}

function context(opts: ToolExecutionOptions<unknown>): ToolContext {
  return {
    callId: opts.toolCallId,
    ...(opts.abortSignal && { signal: opts.abortSignal }),
    attributes: { [NATIVE]: opts } as unknown as Record<string, unknown>,
  };
}

/** What load_skill's execute returns; `toModelOutput` turns it into the tool result the model reads. */
interface LoadOutput {
  readonly ok: boolean;
  readonly content: string;
  readonly tools: readonly string[];
}

/** load_skill, search_skills or read_skill_resource: dispatched with `session.call`, which records loads. */
function builtinTool(t: Tool, sessions: SessionCache, expose: Expose): AiTool {
  return tool({
    description: t.description ?? "",
    inputSchema: jsonSchema<Record<string, unknown>>(t.input_schema as never),
    execute: async (input: Record<string, unknown>, opts: ToolExecutionOptions<unknown>): Promise<LoadOutput> => {
      const session = sessions.find(opts.messages);
      const r: ToolResult = await session.call(t.name, input, {
        callId: opts.toolCallId,
        ...(opts.abortSignal && { signal: opts.abortSignal }),
      });
      return { ok: r.ok, content: r.content, tools: r.load?.status === "loaded" ? r.load.tools : [] };
    },
    toModelOutput: ({ output }) => {
      const o = output as LoadOutput;
      if (!o.ok) return { type: "error-text", value: o.content };
      if (expose !== "deferred" || o.tools.length === 0) return { type: "text", value: o.content };
      return {
        type: "content",
        value: [
          { type: "text", text: o.content },
          ...o.tools.map((name) => ({
            type: "custom" as const,
            providerOptions: { anthropic: { type: "tool-reference", toolName: name } },
          })),
        ],
      };
    },
  }) as AiTool;
}

/** A registry tool: runs as the session's recorded, guarded tool, with the AI SDK call options passed through. */
function registryTool(name: string, own: Tool, sessions: SessionCache, deferred: boolean): AiTool {
  const original = ORIGINAL.get(own);
  const execute = async (input: unknown, opts: ToolExecutionOptions<unknown>) =>
    toolIn(sessions.find(opts.messages), name).execute(input, context(opts));
  const providerOptions = deferred
    ? { ...original?.providerOptions, anthropic: { ...original?.providerOptions?.anthropic, deferLoading: true } }
    : original?.providerOptions;
  if (original) return { ...original, execute, ...(providerOptions && { providerOptions }) } as AiTool;
  return tool({
    description: own.description ?? "",
    inputSchema: jsonSchema(own.input_schema as never),
    execute,
    ...(providerOptions && { providerOptions }),
  }) as AiTool;
}

function lastUserText(messages: readonly ModelMessage[]): string | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i] as ModelMessage;
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    const text = m.content
      .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
      .map((p) => p.text)
      .join("\n");
    return text || undefined;
  }
  return undefined;
}

/** The user's instructions, then Context's system prompt. */
function withSystem(user: Instructions | undefined, system: string): Instructions | undefined {
  if (!system) return user;
  if (user === undefined || user === "") return system;
  if (typeof user === "string") return `${user}\n\n${system}`;
  const ours: SystemModelMessage = { role: "system", content: system };
  return Array.isArray(user) ? [...user, ours] : [user, ours];
}

export { type ScriptedLanguageModel, scriptedModel } from "./testing.js";
