import {
  type BuiltinSchema,
  type LoadResult,
  loadResultText,
  loadSkillSchema,
  RESOURCE_TOOL,
  readResourceSchema,
  SEARCH_TOOL,
  searchSkillsSchema,
  skillBlock,
  skillSection,
} from "./builtins.js";
import { catalogUsage, renderCatalog, searchUsage } from "./catalog.js";
import type { ResolvedOptions, SessionOptions } from "./config.js";
import {
  type CompiledMatcher,
  compileMatcher,
  defineTool,
  didYouMean,
  type Sink,
  SpecError,
  type Tool,
  type ToolContext,
  type ToolMiddleware,
  toErrorInfo,
  wrapTool,
} from "./core.js";
import { ContextError, fmt, SkillNotFound, ToolNotLoaded } from "./errors.js";
import { type ContextEvent, type LoadStatus, publish, type Via } from "./events.js";
import { buildPrompt, type Prompt, type PromptOptions } from "./prompt.js";
import type { SkillRegistry } from "./registry.js";
import { rank } from "./routers/keyword.js";
import type { Skill } from "./skill.js";
import { normalizeText, truncateText } from "./text.js";
import { countTool, toolText } from "./tokens/counter.js";
import { transcriptEvents } from "./transcript.js";
import { issuesOf } from "./validate.js";

/**
 * Where a loaded skill's content lives: the static system prefix (`always` skills and their dependencies), the
 * `session` tier of the system prompt (router, trigger and code loads), or the conversation (model loads).
 */
export type Placement = "static" | "session" | "transcript";

/** One loaded skill as persisted: name, pinned content hash, how and when it was loaded. */
export interface LoadedEntry {
  readonly name: string;
  readonly hash: string;
  readonly via: Via;
  readonly tier: Placement;
  /** Number of distinct user inputs the session had seen when the skill loaded (0 before the first). */
  readonly turn: number;
}

/** One persisted load. `tier` and `turn` may be absent in state from other writers; restore fills them in. */
export interface SessionStateEntry extends Omit<LoadedEntry, "tier" | "turn"> {
  readonly tier?: "session" | "transcript";
  readonly turn?: number;
}

/** The persistable state of a session (`context/session-state/v1`). JSON safe. */
export interface SessionState {
  readonly v: 1;
  /** `registry.digest` when the state was taken. */
  readonly registry?: string;
  /** Skills loaded after session start, in load order. Static (`always`) skills are not listed. */
  readonly loaded: readonly SessionStateEntry[];
  /** Tools called so far, for `tool_called` triggers. */
  readonly called?: readonly string[];
  /**
   * Model-loaded skills whose instructions are already in the transcript but which were since evicted or unloaded.
   * They stay counted against the budget: the conversation still holds them.
   */
  readonly sent?: readonly { readonly name: string; readonly hash: string }[];
}

/** Options for `skills.session()`: registry defaults to override, plus where to resume from. */
export interface SessionInit extends SessionOptions {
  /** Resume from persisted state. */
  state?: SessionState;
  /** Rebuild from a conversation: every load_skill call in it is replayed (no events are emitted for replays). */
  messages?: readonly unknown[];
}

/** A loaded skill. `String(loaded)` is its name; use `session.has(name)` for membership. */
export interface LoadedSkill extends LoadedEntry {
  readonly skill: Skill;
  /** Tokens of the skill's content as placed (its `<skill>` section or `<skill_content>` block). */
  readonly tokens: number;
  toString(): string;
}

/** The result of `session.call`. A value, never an exception, for anything the model can cause. */
export interface ToolResult {
  readonly ok: boolean;
  /** What to send back to the model. */
  readonly content: string;
  /** True when the guard refused the call because no skill binding the tool is loaded. */
  readonly refused: boolean;
  /** The tool's raw return value, for tools that succeeded. */
  readonly value?: unknown;
  /** Core ErrorInfo: `{ type: code or error class, message }`. */
  readonly error?: { readonly type: string; readonly message: string };
  /** Present for load_skill calls. */
  readonly load?: LoadResult;
}

/** Options for one `session.call`. */
export interface CallOptions {
  /** The provider's tool call id. Recorded on the `tool_call` event; `sync()` skips calls it has already seen. */
  callId?: string;
  signal?: AbortSignal;
  /** Record the call here instead of the ambient scope. */
  sink?: Sink;
  /**
   * Extra `ToolContext.attributes` for the tool. Adapters use it to pass the framework's own call details (run
   * context, tool call options) through to a tool converted with their `coreTools`.
   */
  attributes?: Record<string | symbol, unknown>;
}

/** A loaded skill with the tokens its content costs where it is placed. */
interface Entry extends LoadedEntry {
  readonly tokens: number;
}

/** Everything about a session that does not change as skills load. Shared by sessions of one registry object. */
interface Plan {
  readonly statics: readonly Entry[];
  readonly staticSet: ReadonlySet<string>;
  readonly loadable: readonly Skill[];
  readonly loadableSet: ReadonlySet<string>;
  /** Skills a router may pick: `router` and `model` skills inside the grant, with loadable dependencies. */
  readonly routable: readonly Skill[];
  readonly searchMode: boolean;
  readonly builtins: readonly BuiltinSchema[];
  /** Catalog section text at full detail; undefined when there is no catalog section. */
  readonly catalog: string | undefined;
  /** Catalog tokens with every entry at name level: the least the catalog can cost. */
  readonly catalogFloor: number;
  readonly instructions: string;
  readonly instructionsTokens: number;
  readonly staticSkillTokens: number;
  /** Tools bound by at least one skill, sorted. */
  readonly bindable: readonly string[];
  /** Skills inside the grant with everything they require: the only skills any path can load in this session. */
  readonly granted: ReadonlySet<string>;
  readonly triggerSkills: readonly Skill[];
  readonly toolTokens: (name: string) => number;
}

/** State-dependent values, recomputed once per change. */
interface Derived {
  readonly visible: readonly string[];
  readonly visibleSet: ReadonlySet<string>;
  readonly toolsTokens: number;
  readonly contentTokens: number;
}

/** @internal What the prompt builder reads from a session. */
export interface SessionView {
  readonly plan: Plan;
  readonly entries: readonly Entry[];
  readonly derived: Derived;
  /** Tokens of skill instructions still in the transcript after their skill was evicted or unloaded. */
  readonly sentTokens: number;
}

const PLANS = new WeakMap<SkillRegistry, Plan>();
const MATCHERS = new WeakMap<Skill, CompiledMatcher[]>();
const GUARDED = new WeakMap<Tool, Session>();
const RESULT_SLOT = Symbol.for("viewportai.context.result");
/** Default cap, in tokens, for one read_skill_resource result. Override with `budget.sections.resources`. */
export const RESOURCE_CAP = 8_000;
/** Only model loads give way under budget pressure: a router or trigger load is policy and is never evicted. */
const EVICTABLE: ReadonlySet<Via> = new Set(["model"]);

/**
 * One conversation's view of a registry: which skills are loaded, which tools are bound, and the next prompt.
 * Cheap to create. Never share one between conversations; adapters build one per run.
 *
 *     const session = skills.session();
 *     await session.call("load_skill", { name: "refunds" });
 *     session.prompt("My order arrived damaged.").toolNames; // ["load_skill", "lookup_order", "issue_refund"]
 */
export class Session {
  /** The registry this session reads (with this session's option overrides applied). */
  readonly registry: SkillRegistry;
  /** Resolved options. */
  readonly options: ResolvedOptions;
  #plan: Plan;
  #entries: Entry[] = [];
  /** Events of a load applied early in session.call, published later inside core's recording of the call. */
  #held: ContextEvent[] | undefined;
  /** Transcript-tier entries no longer loaded: their instructions were sent and stay in the conversation. */
  #sent: Entry[] = [];
  #names = new Set<string>();
  #called = new Set<string>();
  #replayed = new Set<string>();
  #inputs = new Set<string>();
  #missing: string[] = [];
  /** Tools made callable by a model load in the current step, with the skill that bound them (see nextStep). */
  readonly #pending = new Map<string, string>();
  readonly #rejected: string[] = [];
  #turn = 0;
  #version = 0;
  #derived: { version: number; value: Derived } | undefined;
  #tools: { list: readonly Tool[]; byName: ReadonlyMap<string, Tool> } | undefined;

  constructor(registry: SkillRegistry, init: SessionInit = {}) {
    const { state, messages, ...overrides } = init;
    const set = Object.values(overrides).some((v) => v !== undefined);
    this.registry = set ? registry.configure(overrides) : registry;
    this.options = this.registry.options;
    this.#plan = planFor(this.registry);
    for (const e of this.#plan.statics) this.#names.add(e.name);
    if (state) this.#restore(state);
    if (messages) this.sync(messages);
  }

  // ------------------------------------------------------------------------------------------------ reading

  /** Loaded skills: static (`always`) first, then in load order. */
  get loaded(): readonly LoadedSkill[] {
    return [...this.#plan.statics, ...this.#entries].map((e) =>
      Object.freeze({ ...e, skill: this.registry.get(e.name), toString: () => e.name }),
    );
  }

  /** Names of loaded skills, in the order of `loaded`. */
  get loadedNames(): readonly string[] {
    return [...this.#plan.statics, ...this.#entries].map((e) => e.name);
  }

  /** True if the skill is loaded. */
  has(name: string): boolean {
    return this.#names.has(name);
  }

  /**
   * Skills this session may load by any path (model, code, triggers, router), sorted: inside `allow` with everything
   * they require. Adapters build per-skill structures from this, never from the whole registry.
   */
  get granted(): readonly string[] {
    return [...this.#plan.granted].sort();
  }

  /**
   * The refusal the model gets for calling `tool` now, exactly as the guard words it, or undefined when the tool is
   * callable or unknown to this session (hidden tools are unknown). Adapters that refuse outside the guard use it.
   */
  refusal(tool: string): string | undefined {
    if (!this.#toolIndex().byName.has(tool) || !this.registry.tools.has(tool)) return undefined;
    if (!this.isBound(tool)) return this.#notLoaded(tool).message;
    const loadedNow = this.#pending.get(tool);
    return loadedNow === undefined ? undefined : new ToolNotLoaded(tool, [], { nextStep: loadedNow }).message;
  }

  /** True if the tool is callable now: built in, ambient, or bound by a loaded skill. */
  isBound(tool: string): boolean {
    return this.#view().derived.visibleSet.has(tool);
  }

  /** Persistable state. JSON safe; resume with `skills.session({ state })`. */
  get state(): SessionState {
    return {
      v: 1,
      registry: this.registry.digest,
      loaded: this.#entries.map(({ name, hash, via, tier, turn }) => ({
        name,
        hash,
        via,
        tier: tier === "static" ? "session" : tier,
        turn,
      })),
      ...(this.#called.size > 0 && { called: [...this.#called] }),
      ...(this.#sent.length > 0 && { sent: this.#sent.map(({ name, hash }) => ({ name, hash })) }),
    };
  }

  /** Loaded skills whose pinned hash differs from the registry's current content (hot reload, resumed state). */
  get stale(): readonly string[] {
    return this.#entries.filter((e) => this.registry.get(e.name).hash !== e.hash).map((e) => e.name);
  }

  /** Skills in resumed state that the registry no longer has. They were skipped, not loaded. */
  get missing(): readonly string[] {
    return this.#missing;
  }

  /**
   * Skills in restored state that this session refused because they could not have been loaded that way (for
   * example a `via: "model"` entry for a `manual` skill, or a skill outside `allow`). They are not loaded.
   */
  get rejected(): readonly string[] {
    return this.#rejected;
  }

  /**
   * Skills the model may load (the catalog and the enum), sorted by name: not static, not `loading: manual`, inside
   * `allow` when set, and with every skill they require loadable too (or static).
   */
  get loadable(): readonly Skill[] {
    return this.#plan.loadable;
  }

  /** True when the catalog is too large for an enum and the session uses search_skills. */
  get searchMode(): boolean {
    return this.#plan.searchMode;
  }

  /** Built-in tool definitions this session exposes, in order: load_skill, search_skills, read_skill_resource. */
  get builtinSchemas(): readonly BuiltinSchema[] {
    return this.#plan.builtins;
  }

  /**
   * Names of tools callable now, in the stable order prompts use: built-ins, ambient tools by name, then tools of
   * loaded skills in load order (each skill's in the order it lists them).
   */
  get visibleToolNames(): readonly string[] {
    return this.#view().derived.visible;
  }

  /**
   * Every tool a framework should register for this session: the built-ins, then every bindable and ambient tool by
   * name, each a recorded core tool with the guard inside (`wrapTool(tool, session.guard)`). Stable for the life of
   * the session. Visibility per step comes from `prompt().toolNames`.
   */
  get tools(): readonly Tool[] {
    return this.#toolIndex().list;
  }

  // ------------------------------------------------------------------------------------------------- prompt

  /**
   * Build the next request. Deterministic for a given state and arguments. `input` is the new user message: it
   * feeds triggers and a sync router (each distinct input once) and is never put in the system prompt. Emits one
   * `context_assembly` event.
   *
   *     const p = session.prompt("Where is A-1001?", { extra: { date: "2026-11-25" } });
   */
  prompt(input?: string, options: PromptOptions = {}): Prompt {
    if (input !== undefined && typeof input !== "string") {
      throw new TypeError(
        "prompt(input, options): input is the new user message as a string; pass messages as prompt(input, { messages }).",
      );
    }
    this.#pending.clear();
    if (input !== undefined) this.#applyInput(input, false);
    const p = buildPrompt(this, this.#view(), input, options);
    publish(this.options, p.toEvent(), { prompt: p });
    return p;
  }

  /**
   * The model's next step begins: tools bound by `load_skill` calls in the previous step become callable. `prompt()`
   * does this, since every step starts by building one. Call it yourself only if your loop dispatches tool calls of
   * several model steps without building a prompt in between. Until then, a tool called in the same model step as
   * the `load_skill` that bound it is refused: the model has not read the skill's instructions yet.
   */
  nextStep(): void {
    this.#pending.clear();
  }

  /** Run triggers and the router for an input, awaiting an async router. Call it before `prompt(input)`. */
  async prepare(input: string): Promise<void> {
    await this.#applyInput(input, true);
  }

  // ------------------------------------------------------------------------------------------------ loading

  /**
   * Load a skill from code (`via: manual`) into the session tier of the system prompt. Synchronous and atomic.
   * Throws `SkillNotFound` for unknown names (a code mistake); budget outcomes and a skill outside `allow`
   * (`not_allowed`) are returned as values.
   *
   *     session.load("refunds").status; // "loaded" | "already_loaded" | "over_budget" | "not_allowed"
   */
  load(name: string): LoadResult {
    if (!this.registry.has(name)) throw new SkillNotFound(name, didYouMean(name, this.registry.names));
    // `allow` binds code too: a skill outside the grant (or needing one outside it) is refused like a model load.
    const outside = this.#outsideGrant(name);
    if (outside !== undefined) {
      const message =
        outside === name
          ? `${name} cannot be loaded in this session.`
          : `${name} requires ${outside}, which cannot be loaded in this session.`;
      return this.#result(true, "manual", { status: "not_allowed", skill: name, message });
    }
    return this.#load(name, "manual", "session", true);
  }

  /**
   * Unload a skill loaded after session start, and any dependency it alone required. Returns false when the skill
   * is not loaded. Throws for unknown names, static (`always`) skills, and skills another loaded skill requires.
   */
  unload(name: string): boolean {
    if (!this.registry.has(name)) throw new SkillNotFound(name, didYouMean(name, this.registry.names));
    if (this.#plan.staticSet.has(name)) {
      throw new ContextError(
        "context.unload_static",
        `${name} is loaded for every session (always) and cannot be unloaded.`,
      );
    }
    if (!this.has(name)) return false;
    const by = this.#entries.find((e) => e.name !== name && this.registry.closure(e.name).includes(name));
    if (by) {
      throw new ContextError(
        "context.skill_required_by",
        `Cannot unload ${name}: ${by.name} requires it. Unload ${by.name} first.`,
      );
    }
    const kept = this.#entries.filter((e) => e.name !== name);
    const deps = this.#garbage(kept, undefined);
    this.#commit(kept.filter((e) => !deps.includes(e.name)));
    publish(this.options, { type: "skill_unload", skill: name, reason: "manual" });
    for (const d of deps) publish(this.options, { type: "skill_unload", skill: d, reason: "dependency" });
    return true;
  }

  /**
   * The one dispatch path, exactly what an adapter does when the model calls a tool: load_skill, search_skills,
   * read_skill_resource or a registry tool, through `session.tools` (so the call is recorded as a core `tool_call`,
   * and the guard refuses unbound tools). State changes from load_skill happen before the first await, so parallel
   * calls from one model turn apply in call order.
   *
   *     await session.call("load_skill", { name: "refunds" });
   *     (await session.call("search_docs", { query: "x" })).refused; // true until the docs skill loads
   */
  async call(name: string, args: Record<string, unknown> = {}, options: CallOptions = {}): Promise<ToolResult> {
    if (options.callId !== undefined) this.#replayed.add(options.callId);
    const tool = this.#toolIndex().byName.get(name);
    if (!tool) {
      const hint = didYouMean(name, this.visibleToolNames);
      return fail("context.tool_unknown", `There is no tool named "${name}".${hint ? ` Did you mean "${hint}"?` : ""}`);
    }
    // A load changes state here, synchronously, before anything is awaited: parallel calls from one model message then
    // apply in call order whatever core awaits inside its tool wrapper (argument parsing, validation).
    const slot: { result?: ToolResult; applied?: ToolResult; events?: ContextEvent[] } = {};
    if (name === this.options.toolName && !options.signal?.aborted) {
      this.#held = [];
      try {
        slot.applied = this.#callLoad(args && typeof args === "object" ? args : {});
      } finally {
        slot.events = this.#held;
        this.#held = undefined;
      }
    }
    const ctx: ToolContext = {
      ...(options.callId !== undefined && { callId: options.callId }),
      ...(options.signal && { signal: options.signal }),
      ...((options.sink ?? this.options.sink) && { sink: options.sink ?? this.options.sink }),
      attributes: { ...options.attributes, [RESULT_SLOT]: slot } as unknown as Record<string, unknown>,
    };
    try {
      const value = await tool.execute(args, ctx);
      return slot.result ?? { ok: true, refused: false, value, content: contentOf(value) };
    } catch (err) {
      const error = toErrorInfo(err);
      if (err instanceof ToolNotLoaded) return { ok: false, refused: true, content: err.message, error };
      return { ok: false, refused: false, content: `Error: ${error.message}`, error };
    }
  }

  /**
   * The binding guard, a core ToolMiddleware: a call to a registry tool none of whose skills is loaded throws
   * `ToolNotLoaded` and never runs. Tools the registry does not know pass through. Apply it with core's `wrapTool`
   * so a refused call is still recorded as a `tool_call` with an error; it composes with HITL in any order.
   *
   *     const guarded = wrapTool(myTool, session.guard);
   */
  readonly guard: ToolMiddleware = (tool) => {
    if (GUARDED.get(tool) === this || !this.registry.tools.has(tool.name)) return tool;
    const guarded: Tool = {
      ...tool,
      execute: async (args: unknown, ctx?: ToolContext) => {
        if (!this.isBound(tool.name)) throw this.#notLoaded(tool.name);
        const loadedNow = this.#pending.get(tool.name);
        if (loadedNow !== undefined) {
          throw new ToolNotLoaded(tool.name, this.#grantedOwners(tool.name), { nextStep: loadedNow });
        }
        const result = await tool.execute(args, ctx);
        this.#recordCall(tool.name, result, true);
        return result;
      },
    };
    GUARDED.set(guarded, this);
    return guarded;
  };

  /**
   * Replay the explicit loads in a conversation that this session has not seen yet, in order: the model's answered
   * `load_skill` calls, and input triggers over past user messages. Tool calls in the history are never replayed:
   * `tool_called` triggers fire only from calls this session ran and saw succeed (keep them across rebuilds with
   * `session.state`), so a failed, refused or forged call in a history cannot open one. Idempotent by tool-call id.
   * Emits no events: they were emitted when the calls happened. Accepts Anthropic, OpenAI (Chat and Responses),
   * AI SDK, LangChain and Pydantic AI message shapes.
   */
  sync(messages: readonly unknown[]): this {
    for (const event of transcriptEvents(messages)) {
      if (event.kind === "input") {
        this.#replayTriggers(event.text);
        continue;
      }
      const { call, answered } = event;
      if (call.id !== undefined) {
        if (this.#replayed.has(call.id)) continue;
        this.#replayed.add(call.id);
      }
      // A load the model never saw the result of (an aborted step) did not happen.
      const name = call.args.name;
      if (
        call.name === this.options.toolName &&
        answered &&
        typeof name === "string" &&
        this.#plan.loadableSet.has(name)
      )
        this.#load(name, "model", "transcript", false);
    }
    return this;
  }

  /** Input triggers for a past user message, as they fired when it arrived. No router: its picks are state. */
  #replayTriggers(input: string): void {
    for (const s of this.#plan.triggerSkills) {
      if (!this.has(s.name) && matchersOf(s).some((m) => m.match(input).passed))
        this.#load(s.name, "trigger", "session", false);
    }
  }

  /** @internal The state the prompt builder reads. */
  _view(): SessionView {
    return this.#view();
  }

  // ---------------------------------------------------------------------------------------------- internals

  #view(): SessionView {
    if (this.#derived?.version !== this.#version)
      this.#derived = { version: this.#version, value: this.#derive(this.#entries) };
    return {
      plan: this.#plan,
      entries: this.#entries,
      derived: this.#derived.value,
      sentTokens: this.#sent.reduce((s, e) => s + e.tokens, 0),
    };
  }

  /** Visible tools and token totals for a set of loaded entries (the current ones, or a candidate set). */
  #derive(entries: readonly Entry[]): Derived {
    const plan = this.#plan;
    const visible: string[] = plan.builtins.map((b) => b.name);
    const visibleSet = new Set(visible);
    const add = (t: string) => {
      if (!visibleSet.has(t)) {
        visibleSet.add(t);
        visible.push(t);
      }
    };
    for (const t of this.registry.ambient) add(t);
    for (const e of plan.statics) for (const t of this.registry.get(e.name).tools) add(t);
    for (const e of entries) for (const t of this.registry.get(e.name).tools) add(t);
    const counted =
      this.options.expose === "allowed" ? [...visible, ...plan.bindable.filter((t) => !visibleSet.has(t))] : visible;
    return {
      visible,
      visibleSet,
      toolsTokens: counted.reduce((s, t) => s + plan.toolTokens(t), 0),
      contentTokens: entries.reduce((s, e) => s + e.tokens, 0),
    };
  }

  #commit(entries: Entry[]): void {
    // A model-loaded skill's instructions were sent in a load_skill result and cannot be un-sent: when it leaves the
    // loaded set (evicted or unloaded) it stays counted. Eviction frees only its tool schemas.
    const keep = new Set(entries);
    for (const e of this.#entries) if (e.tier === "transcript" && !keep.has(e)) this.#sent.push(e);
    this.#entries = entries;
    this.#names = new Set([...this.#plan.statics.map((e) => e.name), ...entries.map((e) => e.name)]);
    this.#version++;
  }

  #toolIndex(): { list: readonly Tool[]; byName: ReadonlyMap<string, Tool> } {
    if (!this.#tools) {
      const builtins = this.#plan.builtins.map((b) => this.#builtinTool(b));
      // Ambient tools and tools a granted skill binds: a tool only skills outside `allow` bind is never registered.
      const bindable = new Set([...this.#plan.bindable, ...this.registry.ambient]);
      const rest = [...this.registry.tools.keys()]
        .filter((n) => bindable.has(n) || this.registry.ownersOf(n).length === 0)
        .sort()
        .map((n) => wrapTool(recordedOnce(this.registry.tools.get(n) as Tool), this.guard));
      const list = Object.freeze([...builtins, ...rest]);
      this.#tools = { list, byName: new Map(list.map((t) => [t.name, t])) };
    }
    return this.#tools;
  }

  #restore(state: SessionState): void {
    const issues = issuesOf("context/session-state/v1", state, { file: "session state" });
    if (issues.length > 0) throw new SpecError(issues, { code: "context.state_invalid", subject: "session state" });
    const entries: Entry[] = [];
    const have = new Set(this.#plan.staticSet);
    for (const e of state.loaded) {
      if (!this.registry.has(e.name)) {
        this.#missing.push(e.name);
        continue;
      }
      if (have.has(e.name)) continue;
      if (!this.#couldHaveLoaded(e)) {
        this.#rejected.push(e.name);
        continue;
      }
      const tier: Placement =
        e.tier === "session" || e.tier === "transcript" ? e.tier : e.via === "model" ? "transcript" : "session";
      // A dependency added to the registry since the state was saved loads first, so the closure always holds.
      for (const n of this.registry.closure(e.name)) {
        if (have.has(n)) continue;
        have.add(n);
        const s = this.registry.get(n);
        const pinned = n === e.name ? e.hash : s.hash;
        entries.push(this.#entry(s, n === e.name ? e.via : "requires", tier, e.turn ?? 0, pinned));
      }
    }
    for (const c of state.called ?? []) this.#called.add(c);
    // Instructions already in the transcript stay counted; their content is recounted with this session's counter.
    // Each skill and content digest counts once: a repeated entry cannot inflate the budget.
    const seen = new Set<string>();
    for (const e of state.sent ?? []) {
      const key = `${e.name}\u0000${e.hash}`;
      if (seen.has(key) || !this.registry.has(e.name)) continue;
      seen.add(key);
      this.#sent.push(this.#entry(this.registry.get(e.name), "model", "transcript", 0, e.hash));
    }
    this.#commit(entries);
    // `called` is a record, never a gate: tool_called triggers are judged on each live call (and its result), so a
    // restored list neither opens a trigger nor keeps one from firing on the next successful call.
  }

  /**
   * Whether a saved entry is consistent with how this session could have loaded it: model loads only of skills the
   * model may load, router loads only of skills a router may pick, trigger loads only of trigger skills. `requires`
   * entries are re-derived from their dependents, never taken on their own. `manual` (code) loads are the host's
   * call, so state that a client can write must never reach `state=` unchecked (see the LangGraph adapter). Every
   * entry, `manual` included, must be inside `allow` with everything it requires.
   */
  #couldHaveLoaded(e: SessionStateEntry): boolean {
    if (this.#outsideGrant(e.name) !== undefined) return false;
    switch (e.via) {
      case "model":
        return this.#plan.loadableSet.has(e.name);
      case "router":
        return this.options.router !== undefined && this.#plan.routable.some((s) => s.name === e.name);
      case "trigger":
        return this.#plan.triggerSkills.some((t) => t.name === e.name);
      case "manual":
        return true;
      default:
        return false;
    }
  }

  /**
   * The refusal for a tool that is not bound: name the skills the model may load; with none, say the tool may become
   * available (a granted trigger, router or code-only skill binds it) or cannot be used in this session.
   */
  #notLoaded(tool: string): ToolNotLoaded {
    const owners = this.#grantedOwners(tool);
    const later = owners.length === 0 && this.registry.ownersOf(tool).some((s) => this.#plan.granted.has(s));
    return new ToolNotLoaded(tool, owners, { later });
  }

  /** Skills binding `tool` that the model may load: refusals never point the model at a load that would fail. */
  #grantedOwners(tool: string): string[] {
    return this.registry.ownersOf(tool).filter((s) => this.#plan.loadableSet.has(s));
  }

  #emit(event: ContextEvent): void {
    if (this.#held) this.#held.push(event);
    else publish(this.options, event);
  }

  /** The first skill in `name`'s closure that is outside `allow` and not static, if any. */
  #outsideGrant(name: string): string | undefined {
    const allow = this.options.allow;
    if (allow === undefined) return undefined;
    return this.registry.closure(name).find((n) => !this.#plan.staticSet.has(n) && !allow.includes(n));
  }

  #entry(s: Skill, via: Via, tier: Placement, turn: number, hash = s.hash): Entry {
    const text = tier === "transcript" ? skillBlock(s) : skillSection(s);
    return { name: s.name, hash, via, tier, turn, tokens: this.options.counter.count(text) };
  }

  /** Dependencies loaded via `requires` that no remaining entry (or the skill being loaded) needs any more. */
  #garbage(entries: readonly Entry[], loading: string | undefined): string[] {
    const needed = new Set<string>(loading === undefined ? [] : this.registry.closure(loading));
    for (const e of entries) if (e.via !== "requires") for (const n of this.registry.closure(e.name)) needed.add(n);
    return entries.filter((e) => e.via === "requires" && !needed.has(e.name)).map((e) => e.name);
  }

  /** What `entries` cost against each budget constraint. */
  #usage(entries: readonly Entry[]): { total: number; skills: number; tools: number; derived: Derived } {
    const plan = this.#plan;
    const derived = this.#derive(entries);
    // Instructions already sent stay counted, including those of transcript entries this candidate set would drop.
    const kept = new Set(entries);
    let sent = this.#sent.reduce((s, e) => s + e.tokens, 0);
    for (const e of this.#entries) if (e.tier === "transcript" && !kept.has(e)) sent += e.tokens;
    const skills = plan.staticSkillTokens + derived.contentTokens + sent;
    return {
      total: plan.instructionsTokens + plan.catalogFloor + skills + derived.toolsTokens,
      skills,
      tools: derived.toolsTokens,
      derived,
    };
  }

  /** The first budget constraint `entries` violate (`input_tokens`, then the skills and tools caps), if any. */
  #overBudget(
    entries: readonly Entry[],
  ): { key: "total" | "skills" | "tools"; where: string; limit: number } | undefined {
    const budget = this.options.budget;
    if (!budget) return undefined;
    const u = this.#usage(entries);
    if (budget.input_tokens !== undefined && u.total > budget.input_tokens)
      return { key: "total", where: "", limit: budget.input_tokens };
    const caps = budget.sections ?? {};
    if (caps.skills !== undefined && u.skills > caps.skills)
      return { key: "skills", where: " in the skills section", limit: caps.skills };
    if (caps.tools !== undefined && u.tools > caps.tools)
      return { key: "tools", where: " in the tools section", limit: caps.tools };
    return undefined;
  }

  /**
   * Load `name` and its missing dependencies (dependency order) at `tier`. Checks the budget against what Context
   * will send next with the catalog at its floor (prompt() degrades the catalog before anything else gives way):
   * instructions + static skills + catalog floor + every loaded skill's content + counted tool schemas. Over budget,
   * `evict` removes the lowest-priority, earliest-loaded model/router/trigger skills (never required ones, never a
   * dependency of a remaining skill) until it fits; otherwise nothing changes and the result is `over_budget`.
   */
  #load(name: string, via: Via, tier: Placement, emitEvents: boolean): LoadResult {
    const target = this.registry.get(name);
    if (this.has(name))
      return this.#result(emitEvents, via, {
        status: "already_loaded",
        skill: name,
        message: `${name} is already loaded.`,
      });
    const added = this.registry
      .closure(name)
      .filter((n) => !this.has(n))
      .map((n) => this.#entry(this.registry.get(n), n === name ? via : "requires", tier, this.#turn));

    let kept: Entry[] = [...this.#entries];
    const evicted: string[] = [];
    let over = this.#overBudget([...kept, ...added]);
    if (over && this.options.onOverBudget === "evict") {
      const protect = new Set([...this.options.required, ...this.registry.closure(name)]);
      const order = kept
        .map((e, i) => ({ e, i }))
        // Only model loads give way (EVICTABLE): a trigger or router load is policy and is never evicted.
        .filter(({ e }) => EVICTABLE.has(e.via) && !protect.has(e.name))
        .sort((a, b) => this.registry.get(a.e.name).priority - this.registry.get(b.e.name).priority || a.i - b.i)
        .map(({ e }) => e.name);
      while (over) {
        const next = order.find(
          (n) =>
            kept.some((e) => e.name === n) &&
            !kept.some((e) => e.name !== n && this.registry.closure(e.name).includes(n)),
        );
        if (next === undefined) break;
        kept = kept.filter((e) => e.name !== next);
        const deps = this.#garbage(kept, name);
        kept = kept.filter((e) => !deps.includes(e.name));
        evicted.push(next, ...deps);
        over = this.#overBudget([...kept, ...added]);
      }
    }
    if (over) {
      // Nothing changes. Report what the load needs and what is free against the binding constraint, and the loaded
      // skill whose unload would free the most there.
      const now = this.#usage(this.#entries);
      const next = this.#usage([...this.#entries, ...added]);
      const needs = next[over.key] - now[over.key];
      const free = Math.max(0, over.limit - now[over.key]);
      // Only code can unload (session.unload), so only a code load gets "unload X first". The model has no unload
      // tool: it is told what it can do, which is to carry on without the skill.
      let advice =
        via !== "manual"
          ? this.options.onOverBudget === "evict"
            ? " Nothing more can be unloaded to make room. Continue without it."
            : " Continue with the skills already loaded."
          : "";
      let best = 0;
      for (const e of via === "manual" ? this.#entries : []) {
        if (
          this.options.required.includes(e.name) ||
          this.#entries.some((x) => x.name !== e.name && this.registry.closure(x.name).includes(e.name))
        )
          continue;
        const freed = now[over.key] - this.#usage(this.#entries.filter((x) => x.name !== e.name))[over.key];
        if (freed > best) {
          best = freed;
          advice = ` Unload ${e.name} (${fmt(freed)} tokens) first.`;
        }
      }
      return this.#result(emitEvents, via, {
        status: "over_budget",
        skill: name,
        tokens: next.total - now.total,
        message: `Loading ${name} needs ${fmt(needs)} tokens; only ${fmt(free)} are free${over.where}.${advice}`,
      });
    }
    const before = this.#derive(kept);
    const after = this.#derive([...kept, ...added]);
    const cost = after.contentTokens - before.contentTokens + after.toolsTokens - before.toolsTokens;

    // Attribute newly visible tools to the first added skill that binds them, for per-skill events.
    const newTools = after.visible.filter((t) => !before.visibleSet.has(t));
    const allowed = this.options.expose === "allowed";
    const toolsOf = new Map<string, string[]>();
    const claimed = new Set<string>();
    for (const e of added) {
      const mine = this.registry.get(e.name).tools.filter((t) => newTools.includes(t) && !claimed.has(t));
      for (const t of mine) claimed.add(t);
      toolsOf.set(e.name, mine);
    }
    this.#commit([...kept, ...added]);
    if (emitEvents) {
      for (const e of evicted) this.#emit({ type: "skill_unload", skill: e, reason: "evicted" });
      for (const e of added) {
        if (e.name === name) continue;
        const tools = toolsOf.get(e.name) ?? [];
        const tokens = e.tokens + (allowed ? 0 : tools.reduce((s, t) => s + this.#plan.toolTokens(t), 0));
        this.#emit({
          type: "skill_load",
          skill: e.name,
          tools,
          tokens,
          via: "requires",
          status: "loaded",
          hash: e.hash,
        });
      }
    }
    const own = toolsOf.get(name) ?? [];
    const ownTokens =
      (added.find((e) => e.name === name)?.tokens ?? 0) +
      (allowed ? 0 : own.reduce((s, t) => s + this.#plan.toolTokens(t), 0));
    return this.#result(
      emitEvents,
      via,
      {
        status: "loaded",
        skill: name,
        tokens: cost,
        tools: newTools,
        also_loaded: added.filter((e) => e.name !== name).map((e) => e.name),
        evicted,
      },
      { tokens: ownTokens, tools: own, hash: target.hash },
    );
  }

  #result(
    emitEvents: boolean,
    via: Via,
    r: Partial<LoadResult> & { status: LoadStatus; skill: string },
    event: { tokens: number; tools: readonly string[]; hash: string } = { tokens: r.tokens ?? 0, tools: [], hash: "" },
  ): LoadResult {
    const result: LoadResult = { tokens: 0, tools: [], also_loaded: [], evicted: [], message: null, ...r };
    if (emitEvents) {
      this.#emit({
        type: "skill_load",
        skill: result.skill,
        tools: event.tools,
        tokens: event.tokens,
        via,
        status: result.status,
        ...(event.hash && { hash: event.hash }),
        ...(result.evicted.length > 0 && { evicted: result.evicted }),
      });
    }
    return result;
  }

  #callLoad(args: Record<string, unknown>): ToolResult {
    const name = args.name;
    if (typeof name !== "string" || name.length === 0) {
      return fail("context.args_invalid", `${this.options.toolName} needs a skill name.`);
    }
    const plan = this.#plan;
    if (!plan.loadableSet.has(name)) {
      let status: LoadStatus = "not_allowed";
      let message: string;
      // A skill outside the grant (or needing one outside it) is answered exactly like a name that does not exist,
      // so the model cannot learn which hidden skills a registry holds. Code loads still get `not_allowed`.
      if (!this.registry.has(name) || !plan.granted.has(name)) {
        status = "not_found";
        const hint = didYouMean(
          name,
          plan.loadable.map((s) => s.name),
        );
        message = `No skill named "${name}".${hint ? ` Did you mean "${hint}"?` : ""}`;
      } else if (plan.staticSet.has(name)) {
        status = "already_loaded";
        message = `${name} is already loaded.`;
      } else {
        const blocker = this.registry
          .closure(name)
          .find((n) => n !== name && !plan.staticSet.has(n) && !dependencyMayLoad(this.registry.get(n), this.options));
        message = blocker
          ? `${name} requires ${blocker}, which cannot be loaded in this session.`
          : `${name} cannot be loaded in this session.`;
      }
      const r = this.#result(true, "model", { status, skill: name, message });
      return { ok: status === "already_loaded", refused: false, content: message, load: r };
    }
    const r = this.#load(name, "model", "transcript", true);
    const loaded = r.status === "loaded" ? [...r.also_loaded, r.skill].map((n) => this.registry.get(n)) : [];
    // The model has not read these instructions yet: their tools become callable on its next step.
    for (const t of r.status === "loaded" ? r.tools : []) if (!this.#pending.has(t)) this.#pending.set(t, r.skill);
    return {
      ok: r.status === "loaded" || r.status === "already_loaded",
      refused: false,
      content: loadResultText(r, loaded),
      load: r,
    };
  }

  #callSearch(args: Record<string, unknown>): ToolResult {
    const q = typeof args.query === "string" ? args.query : "";
    const hits = rank(q, this.#plan.loadable).slice(0, 8);
    const content =
      hits.length === 0
        ? "No skills match. Try different words."
        : hits.map((h) => `${h.name}: ${this.registry.get(h.name).description}`).join("\n");
    return { ok: true, refused: false, content, value: hits.map((h) => h.name) };
  }

  async #callResource(args: Record<string, unknown>): Promise<ToolResult> {
    const skill = typeof args.skill === "string" ? args.skill : "";
    const path = typeof args.path === "string" ? args.path : "";
    if (!this.has(skill))
      return fail("context.skill_not_loaded", `Load ${skill || "the skill"} before reading its resources.`);
    if (!isResourcePath(path))
      return fail("context.resource_path_invalid", `"${path}" is not a resource path. Use a path exactly as listed.`);
    try {
      const text = await this.registry.readResource(skill, path);
      const cap = this.options.budget?.sections?.resources ?? RESOURCE_CAP;
      const content = truncateText(text, cap, (t) => this.options.counter.count(t));
      return { ok: true, refused: false, value: content, content };
    } catch (err) {
      const info = toErrorInfo(err);
      return fail(info.type, info.message);
    }
  }

  /**
   * A live call to `name` returned `value` without throwing: fire the tool_called triggers of trigger skills not
   * loaded now whose `result` matcher (if any) accepts the value. Judged on every call, so a failed attempt does not
   * use the trigger up and an evicted policy skill comes back on the next qualifying call.
   */
  #recordCall(name: string, value: unknown, emitEvents: boolean): void {
    this.#called.add(name);
    for (const s of this.#plan.triggerSkills) {
      if (this.has(s.name)) continue;
      if (
        resultMatchersOf(s).some((t) => t.tool === name && (t.result === undefined || t.result.match(value).passed))
      ) {
        const r = this.#load(s.name, "trigger", "session", emitEvents);
        // Mid-step, like a model load: calls the model wrote before the gate opened wait for the next step.
        for (const t of r.status === "loaded" ? r.tools : []) if (!this.#pending.has(t)) this.#pending.set(t, s.name);
      }
    }
  }

  /** Triggers, then the router, for a new input. Returns a promise only for an async router. */
  #applyInput(input: string, allowAsync: boolean): Promise<void> | undefined {
    if (this.#inputs.has(input)) return undefined;
    this.#inputs.add(input);
    this.#turn++;
    for (const s of this.#plan.triggerSkills) {
      if (!this.has(s.name) && matchersOf(s).some((m) => m.match(input).passed))
        this.#load(s.name, "trigger", "session", true);
    }
    const router = this.options.router;
    if (!router) return undefined;
    const candidates = this.#plan.routable.filter((s) => !this.has(s.name));
    const allowed = new Set(candidates.map((s) => s.name));
    const apply = (names: readonly string[]) => {
      for (const n of names) if (allowed.has(n) && !this.has(n)) this.#load(n, "router", "session", true);
    };
    const picked = router.route(input, candidates);
    if (!isPromise(picked)) {
      apply(picked);
      return undefined;
    }
    if (!allowAsync) {
      throw new ContextError(
        "context.router_async",
        `Router "${router.name}" is async. Call \`await session.prepare(input)\` before \`session.prompt()\`.`,
      );
    }
    return picked.then(apply);
  }

  #builtinTool(b: BuiltinSchema): Tool {
    const run = (args: Record<string, unknown>): ToolResult | Promise<ToolResult> => {
      if (b.name === RESOURCE_TOOL) return this.#callResource(args);
      if (b.name === SEARCH_TOOL) return this.#callSearch(args);
      return this.#callLoad(args);
    };
    const raw = {
      name: b.name,
      description: b.description,
      input_schema: b.input_schema,
      // The state change of a load happens synchronously: in session.call before core runs the tool (the result waits
      // in the slot), or inside run() when a framework calls the tool directly.
      execute: async (args: Record<string, unknown>, ctx?: ToolContext) => {
        const slot = (
          ctx?.attributes as
            | Record<symbol, { result?: ToolResult; applied?: ToolResult; events?: ContextEvent[] }>
            | undefined
        )?.[RESULT_SLOT];
        // Events of a load applied in session.call are published here, inside core's recording, so they keep the
        // call as their parent.
        for (const e of slot?.events ?? []) publish(this.options, e);
        // A cancelled step loads nothing, as a rebuild from the transcript would agree (sync drops unanswered loads).
        if (!slot?.applied && ctx?.signal?.aborted) throw ctx.signal.reason ?? new Error("The call was cancelled.");
        const result = slot?.applied ?? (await run(args && typeof args === "object" ? args : {}));
        if (slot) slot.result = result;
        return result.content;
      },
    } as Tool;
    // validate: false: a model's bad arguments (an unknown or hidden skill name) are a result the model reads
    // (`not_found`, `not_allowed`), decided by the session, not a schema error. Arguments are still recorded.
    return defineTool({ ...raw, validate: false } as never) as Tool;
  }
}

const RECORDED = new WeakMap<Tool, Tool>();

/**
 * A tool recorded by core once per tool object, so its argument parser (core compiles the JSON Schema) is built once
 * per process, not once per session. Adapters rebuild a session on every step, and every tenant registry built with
 * `extend` shares the pack's tool objects, so this is the hot path. Keyed by the immutable tool object: nothing
 * per-session or per-tenant is cached.
 */
function recordedOnce(tool: Tool): Tool {
  let r = RECORDED.get(tool);
  if (!r) {
    r = wrapTool(tool);
    RECORDED.set(tool, r);
  }
  return r;
}

/**
 * The model may load only `loading: model` skills inside `allow`: a `router` or `trigger` skill is a gate the model
 * cannot open by naming it. Code loads check `allow` on their own.
 */
function modelMayLoad(s: Skill, o: ResolvedOptions): boolean {
  return s.loading === "model" && (o.allow === undefined || o.allow.includes(s.name));
}

/**
 * A dependency loads through the skill that requires it, so it must be a skill the model could load itself: a
 * `model` skill inside `allow` (static skills are already loaded). A `router`, `trigger` or `manual` dependency would
 * let a model load open a gate.
 */
function dependencyMayLoad(s: Skill, o: ResolvedOptions): boolean {
  return s.loading === "model" && (o.allow === undefined || o.allow.includes(s.name));
}

/** @internal The state-independent plan for a registry's sessions. */
function planFor(registry: SkillRegistry): Plan {
  const hit = PLANS.get(registry);
  if (hit) return hit;
  const o = registry.options;
  const counter = o.counter;
  const count = (t: string) => counter.count(t);

  // Static skills: `always` by priority desc then name, each preceded by its dependencies. `allow` is the grant:
  // a skill marked `loading: always` loads only when it and everything it requires are inside it.
  const grantedName = (n: string) => o.allow === undefined || o.allow.includes(n);
  const granted = new Set([...registry].filter((s) => registry.closure(s.name).every(grantedName)).map((s) => s.name));
  const marked = [...registry].filter((s) => s.loading === "always" && !o.always.includes(s.name)).map((s) => s.name);
  const always = [...o.always, ...marked]
    .filter((n) => registry.closure(n).every(grantedName))
    .sort((a, b) => registry.get(b).priority - registry.get(a).priority || (a < b ? -1 : 1));
  const statics: Entry[] = [];
  const staticSet = new Set<string>();
  for (const name of always) {
    for (const n of registry.closure(name)) {
      if (staticSet.has(n)) continue;
      staticSet.add(n);
      const s = registry.get(n);
      statics.push({
        name: n,
        hash: s.hash,
        via: n === name ? "always" : "requires",
        tier: "static",
        turn: 0,
        tokens: count(skillSection(s)),
      });
    }
  }
  // The model loads only `loading: model` skills; a router picks `router` and `model` skills; triggers fire only
  // their own skills. Dependencies load through the skill that requires them, so they must be granted `model` skills.
  const depsOk = (s: Skill) =>
    registry.closure(s.name).every((n) => n === s.name || staticSet.has(n) || dependencyMayLoad(registry.get(n), o));
  const loadable = [...registry].filter((s) => !staticSet.has(s.name) && modelMayLoad(s, o) && depsOk(s));
  const routable = [...registry].filter(
    (s) =>
      !staticSet.has(s.name) &&
      (s.loading === "router" || s.loading === "model") &&
      (o.allow === undefined || o.allow.includes(s.name)) &&
      depsOk(s),
  );
  const searchMode = loadable.length > o.catalogLimit;
  const builtins: BuiltinSchema[] = [];
  if (loadable.length > 0) {
    const names = searchMode ? undefined : loadable.map((s) => s.name);
    const inTool = o.catalog === "tool" && !searchMode ? renderCatalog(loadable) : undefined;
    builtins.push(loadSkillSchema(o.toolName, names, inTool));
    if (searchMode) builtins.push(searchSkillsSchema(o.toolName));
  }
  if (o.resources) builtins.push(readResourceSchema());
  const builtinByName = new Map(builtins.map((b) => [b.name, b]));

  let catalog: string | undefined;
  let catalogFloor = 0;
  if (loadable.length > 0) {
    if (searchMode) catalog = searchUsage(loadable.length, o.toolName);
    else if (o.catalog === "system") catalog = `${renderCatalog(loadable)}\n${catalogUsage(o.toolName)}`;
    if (catalog !== undefined) {
      catalogFloor = searchMode
        ? count(catalog)
        : count(
            `${renderCatalog(loadable, new Map(loadable.map((s) => [s.name, "name" as const])))}\n${catalogUsage(o.toolName)}`,
          );
    }
  }
  const instructions = normalizeText(o.instructions);
  const builtinTokens = new Map(builtins.map((b) => [b.name, countTool(counter, b)]));
  const plan: Plan = {
    statics,
    staticSet,
    loadable,
    loadableSet: new Set(loadable.map((s) => s.name)),
    routable,
    searchMode,
    builtins,
    catalog,
    catalogFloor,
    instructions,
    instructionsTokens: instructions ? count(instructions) : 0,
    staticSkillTokens: statics.reduce((s, e) => s + e.tokens, 0),
    // Only tools a granted skill binds are declared to the provider, so a skill outside `allow` leaks nothing.
    bindable: [...registry.tools.keys()].filter((n) => registry.ownersOf(n).some((s) => granted.has(s))).sort(),
    granted,
    triggerSkills: [...registry].filter(
      (s) => s.loading === "trigger" && registry.closure(s.name).every((n) => staticSet.has(n) || grantedName(n)),
    ),
    toolTokens: (name) =>
      builtinByName.has(name) ? (builtinTokens.get(name) as number) : registry.toolTokens(name, counter),
  };
  PLANS.set(registry, plan);
  return plan;
}

/**
 * @internal Texts a default session of this registry counts (instructions, catalog, built-in tool definitions), for
 * warming remote counters. The plan built to find them is discarded, so it is rebuilt with warm counts.
 */
export function sessionTexts(registry: SkillRegistry): string[] {
  const plan = planFor(registry);
  PLANS.delete(registry);
  return [plan.instructions, plan.catalog ?? "", ...plan.builtins.map(toolText)].filter(Boolean);
}

function matchersOf(s: Skill): CompiledMatcher[] {
  let m = MATCHERS.get(s);
  if (!m) {
    m = s.triggers.flatMap((t, i) =>
      "input" in t ? [compileMatcher(t.input as never, { at: `triggers[${i}].input` })] : [],
    );
    MATCHERS.set(s, m);
  }
  return m;
}

const RESULT_MATCHERS = new WeakMap<Skill, { tool: string; result: CompiledMatcher | undefined }[]>();

/** A skill's tool_called triggers, with their `result` matchers compiled once. */
function resultMatchersOf(s: Skill): { tool: string; result: CompiledMatcher | undefined }[] {
  let m = RESULT_MATCHERS.get(s);
  if (!m) {
    m = s.triggers.flatMap((t, i) =>
      "tool_called" in t
        ? [
            {
              tool: t.tool_called,
              result:
                t.result === undefined ? undefined : compileMatcher(t.result as never, { at: `triggers[${i}].result` }),
            },
          ]
        : [],
    );
    RESULT_MATCHERS.set(s, m);
  }
  return m;
}

function isPromise<T>(v: T | Promise<T>): v is Promise<T> {
  return typeof (v as { then?: unknown } | null)?.then === "function";
}

/**
 * A resource path as listed: relative, `/`-separated, no empty, `.` or `..` segments, no backslashes, no NUL, no
 * drive letter. Listing membership is checked after this, and the source confines the resolved file again.
 */
export function isResourcePath(p: string): boolean {
  if (p === "" || p.includes("\0") || p.includes("\\") || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return false;
  return p.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");
}

function contentOf(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value ?? null) ?? "null";
  } catch {
    return String(value);
  }
}

function fail(type: string, message: string): ToolResult {
  return { ok: false, refused: false, content: message, error: { type, message } };
}

export type { Prompt };
