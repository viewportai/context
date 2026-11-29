/**
 * OpenAI Agents SDK adapter (`@openai/agents` 0.22+): `withSkills(skills, agent)` returns a clone of your agent
 * whose registry tools enable per turn as skills load.
 *
 *     import { withSkills } from "@viewportai/context/openai-agents";
 *     const agent = withSkills(skills, new Agent({ name: "support", instructions: "You are support." }));
 *     const result = await run(agent, "My order A-1001 arrived damaged.", { context: skills.session() });
 *
 * The clone is shared and stateless. The per-conversation `Session` is the run context (or whatever `sessionFrom`
 * finds in it), so keep passing the same session for every turn of one conversation and a new one per conversation.
 *
 * @module
 */
import {
  type Agent,
  type AgentOutputType,
  type FunctionTool,
  type RunContext,
  type Tool as SdkTool,
  type TextOutput,
  tool,
} from "@openai/agents";
import { Session, SkillRegistry, type Tool, type ToolContext } from "../index.js";

/** Options for {@link withSkills}. */
export interface OpenAIAgentsSkillsOptions<TContext> {
  /**
   * Where the conversation's `Session` lives in your run context. Default: the run context is the session
   * (`run(agent, input, { context: skills.session() })`). Use this when your context is your own type:
   * `sessionFrom: (ctx) => ctx.skills`.
   */
  sessionFrom?: (context: TContext) => Session;
}

const NATIVE = Symbol.for("viewportai.context.openai-agents.call");
const ORIGINAL = new WeakMap<Tool, FunctionTool<unknown>>();

/**
 * A clone of `agent` with Context's tools and instructions. Never mutates `agent`.
 *
 * - `tools`: your agent's own tools (always enabled), then load_skill and every registry tool. Each registry tool
 *   is enabled only while a skill binding it is loaded (`isEnabled`, re-evaluated by the runner every turn), and
 *   every call runs through `session.call`, so the guard refuses an unbound call even if a model sends it anyway.
 * - `instructions`: your agent's instructions (string or function), then Context's system prompt (catalog,
 *   `always` skills, session-tier skills), rebuilt every turn.
 *
 * Routers and input triggers need the user's input: call `await session.prepare(input)` before `run()` if your
 * registry uses them. `tool_called` triggers fire on their own.
 */
export function withSkills<TContext = Session, TOutput extends AgentOutputType = TextOutput>(
  registry: SkillRegistry,
  agent: Agent<TContext, TOutput>,
  options: OpenAIAgentsSkillsOptions<TContext> = {},
): Agent<TContext, TOutput> {
  const sessionOf = (rc: RunContext<TContext>): Session => {
    const s = options.sessionFrom ? options.sessionFrom(rc.context) : rc.context;
    if (!(s instanceof Session) || s.registry !== registry) {
      throw new TypeError(
        "withSkills: no Context session for this run. Pass `{ context: skills.session() }` to run(), or " +
          "`sessionFrom` that returns a session of this registry.",
      );
    }
    return s;
  };

  const template = registry.session();
  const own = (agent.tools ?? []) as SdkTool<TContext>[];
  for (const t of own) {
    if (template.tools.some((c) => c.name === t.name)) {
      throw new TypeError(`withSkills: tool "${t.name}" is both on the agent and in the registry. Pass it once.`);
    }
  }

  const ours = declarationOrder(registry, template.tools).map((t) => contextTool<TContext>(registry, t, sessionOf));
  const instructions = agent.instructions;
  return agent.clone({
    tools: [...own, ...ours] as SdkTool<TContext>[],
    instructions: async (rc: RunContext<TContext>, a: Agent<TContext, TOutput>) => {
      const base = typeof instructions === "function" ? await instructions(rc, a) : instructions;
      const system = sessionOf(rc).prompt().system;
      if (!system) return base;
      return base ? `${base}\n\n${system}` : system;
    },
  });
}

/**
 * Run options that make a call to a tool of an unloaded skill a readable refusal instead of a crashed run. The runner
 * omits disabled tools from the request, and by default a model call to one of them raises `ModelBehaviorError`;
 * with these options the model gets Context's refusal ("issue_refund is not available. Load the refunds skill
 * first.") and can recover. Spread them into `run()` next to your context. Other tool errors keep the SDK's message.
 *
 * Pass the conversation's session (or a registry, for its default grant): the refusal names only skills the model
 * may load in it, and a tool outside its grant gets the SDK's own not-found message, like a name that does not exist.
 *
 *     await run(agent, input, { context: session, ...runOptions(session) });
 */
export function runOptions<A extends { kind: string; toolName: string; defaultMessage: string }>(
  skills: Session | SkillRegistry,
  options: {
    /** Your own formatter: it handles every error that is not a call to a tool of an unloaded skill. */
    toolErrorFormatter?: (args: A) => Promise<string | undefined> | string | undefined;
  } = {},
): {
  toolNotFoundBehavior: "return_error_to_model";
  toolErrorFormatter: (args: A) => Promise<string | undefined> | string | undefined;
} {
  const view = skills instanceof SkillRegistry ? skills.session() : skills;
  return {
    toolNotFoundBehavior: "return_error_to_model",
    toolErrorFormatter: (args) => {
      const refusal = args.kind === "tool_not_found" ? view.refusal(args.toolName) : undefined;
      if (refusal !== undefined) return refusal;
      return options.toolErrorFormatter ? options.toolErrorFormatter(args) : args.defaultMessage;
    },
  };
}

/**
 * Convert OpenAI Agents function tools to core Tools for `loadSkills`. Each keeps its SDK definition: `withSkills`
 * declares the original (its schema, strictness, approval rule and timeouts) and passes the run context through to
 * its `invoke`.
 *
 *     const skills = await loadSkills("skills", { tools: coreTools([lookupOrder, issueRefund]) });
 */
// biome-ignore lint/suspicious/noExplicitAny: accepts function tools of any context, parameter and result type.
export function coreTools(tools: readonly FunctionTool<any, any, any>[]): Tool[] {
  return tools.map((native) => {
    if (native.type !== "function") throw new TypeError(`coreTools: "${String(native.name)}" is not a function tool.`);
    const core: Tool = {
      name: native.name,
      description: native.description,
      input_schema: native.parameters as unknown as Record<string, unknown>,
      execute: async (args: unknown, ctx?: ToolContext) => {
        const given = (ctx?.attributes as Record<symbol, unknown> | undefined)?.[NATIVE] as NativeCall | undefined;
        const rc = given?.runContext ?? new (await runContextClass())(undefined);
        return await native.invoke(rc as RunContext<unknown>, JSON.stringify(args ?? {}), given?.details);
      },
    } as Tool;
    ORIGINAL.set(core, native as FunctionTool<unknown>);
    return core;
  });
}

// ------------------------------------------------------------------------------------------------- internals

interface NativeCall {
  readonly runContext: RunContext<unknown>;
  readonly details: Parameters<FunctionTool<unknown>["invoke"]>[2];
}

let RunContextCtor: (new (context?: unknown) => RunContext<unknown>) | undefined;
async function runContextClass() {
  RunContextCtor ??= (await import("@openai/agents")).RunContext as new (context?: unknown) => RunContext<unknown>;
  return RunContextCtor;
}

/** load_skill, search_skills, read_skill_resource or a registry tool, dispatched through `session.call`. */
function contextTool<TContext>(
  registry: SkillRegistry,
  t: Tool,
  sessionOf: (rc: RunContext<TContext>) => Session,
): FunctionTool<TContext> {
  const name = t.name;
  const bindable = registry.tools.has(name);
  const original = bindable ? ORIGINAL.get(registry.tools.get(name) as Tool) : undefined;
  const isEnabled = bindable
    ? ({ runContext }: { runContext: RunContext<TContext> }) => sessionOf(runContext).isBound(name)
    : true;
  const invoke = async (
    rc: RunContext<TContext>,
    input: string,
    details?: Parameters<FunctionTool<TContext>["invoke"]>[2],
  ): Promise<unknown> => {
    let args: Record<string, unknown> = {};
    try {
      const parsed: unknown = input ? JSON.parse(input) : {};
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
    } catch {
      return `Error: the arguments for ${name} are not valid JSON.`;
    }
    const session = sessionOf(rc);
    const callId = details?.toolCall?.callId;
    const native: NativeCall = { runContext: rc as RunContext<unknown>, details: details as NativeCall["details"] };
    const r = await session.call(name, args, {
      ...(callId !== undefined && { callId }),
      ...(details?.signal && { signal: details.signal }),
      attributes: { [NATIVE]: native },
    });
    return r.ok && original ? r.value : r.content;
  };
  if (original) {
    return {
      ...original,
      invoke: invoke as FunctionTool<TContext>["invoke"],
      isEnabled: async (rc: RunContext<TContext>) => sessionOf(rc).isBound(name),
    } as unknown as FunctionTool<TContext>;
  }
  return tool({
    name,
    description: t.description ?? "",
    parameters: nonStrict(t.input_schema),
    strict: false,
    isEnabled,
    execute: async (input: unknown, rc?: RunContext<TContext>, details?) =>
      invoke(rc as RunContext<TContext>, JSON.stringify(input ?? {}), details),
  }) as unknown as FunctionTool<TContext>;
}

/**
 * The runner sends enabled tools in declaration order, so declare them the way Context orders them: built-ins and
 * ambient tools first, then each skill's tools in the order the skill lists them (skills in registry order).
 */
function declarationOrder(registry: SkillRegistry, tools: readonly Tool[]): Tool[] {
  const rank = new Map<string, number>();
  for (const name of registry.names) for (const t of registry.get(name).tools) if (!rank.has(t)) rank.set(t, rank.size);
  const key = (t: Tool) => rank.get(t.name) ?? -1;
  return [...tools].sort((a, b) => key(a) - key(b));
}

/** The SDK's non-strict JSON schema shape: an object schema with `required` and open `additionalProperties`. */
function nonStrict(schema: Record<string, unknown>): never {
  return {
    ...schema,
    type: "object",
    properties: (schema.properties as Record<string, unknown> | undefined) ?? {},
    required: (schema.required as string[] | undefined) ?? [],
    additionalProperties: schema.additionalProperties ?? true,
  } as never;
}

export { type ScriptedModel, scriptedModel } from "./testing.js";
