import { skillSection } from "./builtins.js";
import { type CatalogLevel, catalogUsage, renderCatalog } from "./catalog.js";
import type { ContextBudget, Expose } from "./config.js";
import { jcsDigest, stableJson, type Tool } from "./core.js";
import { ContextBudgetExceeded, ContextError, fmt } from "./errors.js";
import type { ContextAssemblyEvent } from "./events.js";
import { toolSchema } from "./registry.js";
import { renderAnthropic } from "./render/anthropic.js";
import { renderGemini } from "./render/gemini.js";
import { renderGeneric } from "./render/generic.js";
import { renderOpenAI } from "./render/openai.js";
import type { Session, SessionView } from "./session.js";
import { normalizeText, truncateText } from "./text.js";
import type { ToolSchema } from "./tokens/counter.js";

/** A caller-supplied section for the `turn` tier: retrieved snippets, the date, ids. */
export interface ExtraSection {
  readonly id: string;
  readonly text: string;
  /**
   * Over budget, a section may be cut at a paragraph boundary and then dropped entirely. `false` keeps it whole:
   * never truncated, never dropped. Default true.
   */
  readonly truncate?: boolean;
  /** 0-100, default 50. Lower gives way first; ties go in the order given. */
  readonly priority?: number;
}

/** Arguments for `session.prompt(input, options)`. */
export interface PromptOptions {
  /** The conversation so far. When given, it is counted and the budget scope becomes `request`. */
  messages?: readonly unknown[];
  /** Extra `turn`-tier sections, rendered after everything stable. A record maps id to text. */
  extra?: readonly ExtraSection[] | Readonly<Record<string, string>>;
}

/**
 * Where a section lives. `static`, `session` and `turn` are rendered in the system prompt in that order;
 * `transcript` (model-loaded skills) and `request` (messages, input, tools) are counted, not rendered there.
 */
export type Tier = "static" | "session" | "turn" | "transcript" | "request";

/** One block of a prompt. */
export interface Section {
  readonly id: string;
  readonly tier: Tier;
  readonly tokens: number;
  /** The rendered text, for sections in the system prompt. */
  readonly text?: string;
  /** Never truncated or dropped (everything except turn extras that allow truncation). */
  readonly required: boolean;
  /** Present for skill sections and extras. */
  readonly priority?: number;
}

/** Tokens against the budget. Prints as `1,184 / 8,000 tokens (ok)`. */
export interface BudgetReport {
  readonly input_tokens: number | undefined;
  readonly used: number;
  readonly remaining: number | undefined;
  /** Within `input_tokens` and every section cap. */
  readonly ok: boolean;
  /** `context`: Context's own share; `request`: messages were passed and counted too. */
  readonly scope: "context" | "request";
  /** One entry per section cap in the budget. */
  readonly sections: Readonly<Record<string, { readonly used: number; readonly limit: number; readonly ok: boolean }>>;
  toString(): string;
}

/** One decision the budget fitting made. Ids are section ids, or `catalog:<skill>` for catalog entries. */
export interface Dropped {
  readonly id: string;
  /** `truncated` and `dropped` apply to turn extras; `shortened` (first sentence) and `name_only` to catalog entries. */
  readonly action: "truncated" | "shortened" | "name_only" | "dropped";
  readonly tokens_saved: number;
}

/** Built-in provider names for `prompt.render()`. */
export type Provider = "anthropic" | "openai" | "gemini" | "generic";

/** Turns a prompt into a provider request shape. */
export type Renderer = (prompt: Prompt, options: Record<string, unknown>) => unknown;

const RENDERERS = new Map<string, Renderer>([
  ["anthropic", renderAnthropic as Renderer],
  ["openai", renderOpenAI as Renderer],
  ["gemini", renderGemini as Renderer],
  ["generic", renderGeneric as Renderer],
]);

/**
 * Register a renderer for `prompt.render(name)`.
 *
 *     registerRenderer("mine", (p) => ({ system: p.system, tools: p.toolNames }));
 */
export function registerRenderer(name: string, renderer: Renderer): void {
  RENDERERS.set(name, renderer);
}

type PromptFields = Omit<
  Prompt,
  "render" | "sharesPrefixWith" | "explain" | "throwIfOverBudget" | "toEvent" | "toJSON" | "toString"
>;

/**
 * The next request, as an immutable value. Build it with `session.prompt()`; it does not change when the session
 * does.
 *
 *     const p = session.prompt("Where is A-1001?");
 *     p.toolNames; p.budget.ok; p.render("anthropic");
 */
export class Prompt {
  /** Sections in render order (system tiers), then counted-only sections. */
  declare readonly sections: readonly Section[];
  /** The system prompt: static, session and turn sections joined by blank lines. */
  declare readonly system: string;
  /** Callable tools, in stable order (recorded and guarded). */
  declare readonly tools: readonly Tool[];
  declare readonly toolNames: readonly string[];
  /** Tools callable from the cached prefix: built-ins, ambient, and tools of static and session-tier skills. */
  declare readonly stableToolNames: readonly string[];
  /** Bindable tools not yet bound, sorted: renderers that support deferral declare them up front. */
  declare readonly deferredToolNames: readonly string[];
  declare readonly deferredTools: readonly Tool[];
  declare readonly expose: Expose;
  declare readonly tokens: number;
  declare readonly budget: BudgetReport;
  /** Section ids after which a renderer should place cache markers: the last static and last session section. */
  declare readonly breakpoints: readonly string[];
  /** Digests of the stable prefix: `static`, and `session` (the last link of `chain`, one link per session section). */
  declare readonly prefix: { readonly static: string; readonly session: string; readonly chain: readonly string[] };
  /** What the budget fitting cut, in decision order. */
  declare readonly dropped: readonly Dropped[];
  declare readonly input: string | undefined;
  declare readonly messages: readonly unknown[] | undefined;
  /** Name of the counter that produced the token counts. */
  declare readonly counter: string;
  /** The session that built this prompt (live; the prompt's own fields are a snapshot). */
  declare readonly session: Session;

  /** @internal Built by `session.prompt()`. */
  constructor(init: PromptFields) {
    Object.assign(this, init);
    Object.freeze(this);
  }

  /**
   * Render a provider request shape. Built in: anthropic, openai, gemini, generic.
   *
   *     await client.messages.create({ model, max_tokens: 1024, ...p.render("anthropic") });
   */
  render<T = unknown>(provider: Provider | (string & {}), options: Record<string, unknown> = {}): T {
    const r = RENDERERS.get(provider);
    if (!r) {
      throw new ContextError(
        "context.renderer_unknown",
        `No renderer "${provider}". Built in: ${[...RENDERERS.keys()].sort().join(", ")}; register others with registerRenderer().`,
      );
    }
    return r(this, options) as T;
  }

  /**
   * True when this prompt and `other` share a cacheable prefix: the same static tier, and one session tier is a
   * prefix of the other (appending a skill keeps the cache; changing or reordering one does not).
   */
  sharesPrefixWith(other: Prompt): boolean {
    if (this.prefix.static !== other.prefix.static) return false;
    const [a, b] =
      this.prefix.chain.length <= other.prefix.chain.length
        ? [this.prefix.chain, other.prefix.chain]
        : [other.prefix.chain, this.prefix.chain];
    return a.every((d, i) => d === b[i]);
  }

  /** Throw `ContextBudgetExceeded` if the prompt is over budget. Returns the prompt for chaining. */
  throwIfOverBudget(): this {
    if (this.budget.ok) return this;
    const over = Object.entries(this.budget.sections).filter(([, s]) => !s.ok);
    const limit = this.budget.input_tokens;
    if (limit !== undefined && this.budget.used > limit) {
      const caps = over.map(([id, s]) => `${id} ${fmt(s.used)}/${fmt(s.limit)}`);
      throw new ContextBudgetExceeded(
        this.budget.used,
        limit,
        caps.length > 0 ? `Also over in: ${caps.join(", ")}.` : "What Context must send does not fit.",
      );
    }
    const [id, s] = over[0] as [string, { used: number; limit: number }];
    throw new ContextBudgetExceeded(s.used, s.limit, `The ${id} section is over its cap.`);
  }

  /** A human table: one line per section with tokens, then tools, budget and what was dropped. */
  explain(): string {
    const rows = this.sections.map((s) => `  ${s.tier.padEnd(10)} ${s.id.padEnd(32)} ${fmt(s.tokens).padStart(8)}`);
    const lines = [
      `prompt (${this.counter})`,
      ...rows,
      `  tools: ${this.toolNames.join(", ") || "(none)"}${this.deferredToolNames.length ? `  deferred: ${this.deferredToolNames.length}` : ""}`,
      `  budget: ${String(this.budget)}`,
    ];
    for (const d of this.dropped) lines.push(`  ${d.action} ${d.id} (saved ${fmt(d.tokens_saved)})`);
    return lines.join("\n");
  }

  /** Same as `explain()`. */
  toString(): string {
    return this.explain();
  }

  /** The `context_assembly` event for this prompt. */
  toEvent(): ContextAssemblyEvent {
    const budget = this.session.options.budget;
    return {
      type: "context_assembly",
      tokens: this.tokens,
      ...(budget !== undefined && { budget }),
      sections: this.sections.map((s) => ({ id: s.id, tokens: s.tokens })),
      ...(this.dropped.length > 0 && { dropped: this.dropped.map((d) => d.id) }),
      cache_prefix_hash: this.prefix.session,
    };
  }

  /** A JSON-safe summary (no tool functions), stable for snapshots and conformance vectors. */
  toJSON(): Record<string, unknown> {
    const { toString: _t, ...rest } = this.budget;
    const budget = { ...rest, input_tokens: rest.input_tokens ?? null, remaining: rest.remaining ?? null };
    return {
      sections: this.sections.map(({ text: _x, ...rest }) => rest),
      system: this.system,
      tool_names: this.toolNames,
      stable_tool_names: this.stableToolNames,
      deferred_tool_names: this.deferredToolNames,
      tokens: this.tokens,
      budget,
      breakpoints: this.breakpoints,
      prefix: { static: this.prefix.static, session: this.prefix.session },
      dropped: this.dropped,
    };
  }
}

const STATIC_DIGESTS = new WeakMap<object, Map<string, string>>();
const CHAIN_DIGESTS = new WeakMap<object, Map<string, string>>();
const MIN_TRUNCATE = 32;

/**
 * @internal Build a prompt from a session's state. Pure: no events, no state changes.
 *
 * Fitting (DESIGN 6.4, as amended): skill sections are never dropped. When the total exceeds `input_tokens` or a
 * section exceeds its cap, in this order:
 * 1. A turn extra over its own section cap is truncated to the cap (dropped if the cap is under 32 tokens).
 * 2. While over `input_tokens`, each turn extra in turn (ascending priority, then the order given) is truncated to
 *    what still fits when that leaves it at least 32 tokens, else dropped. A second pass in the same order drops
 *    extras that are still in while the total is over (truncation markers can leave a few tokens over).
 *    `truncate: false` extras are never touched.
 * 3. Catalog entries (ascending skill priority, then name) shorten to their first sentence, then (second pass) to
 *    the name only, while the total or the catalog cap is exceeded.
 * Whatever remains over is reported as `budget.ok = false`.
 */
export function buildPrompt(
  session: Session,
  view: SessionView,
  input: string | undefined,
  options: PromptOptions,
): Prompt {
  const { plan, entries, derived } = view;
  const reg = session.registry;
  const opts = session.options;
  const count = (t: string) => opts.counter.count(t);
  const budget: ContextBudget | undefined = opts.budget;
  const expose = opts.expose;
  const dropped = new Map<string, Dropped>();
  const note = (id: string, action: Dropped["action"], saved: number) => {
    const prev = dropped.get(id);
    dropped.delete(id); // re-insert: entries are ordered by each id's last decision, with its final action
    dropped.set(id, { id, action, tokens_saved: (prev?.tokens_saved ?? 0) + saved });
  };

  // ---- tools
  const visible = derived.visible;
  const index = new Map(session.tools.map((t) => [t.name, t]));
  const deferredNames = plan.bindable.filter((n) => !derived.visibleSet.has(n));
  const builtinNames = new Set(plan.builtins.map((b) => b.name));
  const schemaOf = (n: string): ToolSchema =>
    builtinNames.has(n)
      ? (plan.builtins.find((b) => b.name === n) as ToolSchema)
      : toolSchema(reg.tools.get(n) as Tool);

  // ---- system sections
  const sections: Section[] = [];
  if (plan.instructions)
    sections.push({
      id: "instructions",
      tier: "static",
      tokens: plan.instructionsTokens,
      text: plan.instructions,
      required: true,
    });
  for (const e of plan.statics) {
    const s = reg.get(e.name);
    sections.push({
      id: `skill:${e.name}`,
      tier: "static",
      tokens: e.tokens,
      text: skillSection(s),
      required: true,
      priority: s.priority,
    });
  }
  let catalogIdx = -1;
  if (plan.catalog !== undefined) {
    catalogIdx = sections.length;
    sections.push({ id: "catalog", tier: "static", tokens: count(plan.catalog), text: plan.catalog, required: true });
  }
  for (const e of entries) {
    if (e.tier !== "session") continue;
    const s = reg.get(e.name);
    sections.push({
      id: `skill:${e.name}`,
      tier: "session",
      tokens: e.tokens,
      text: skillSection(s),
      required: true,
      priority: s.priority,
    });
  }
  const extras: ExtraSection[] = Array.isArray(options.extra)
    ? (options.extra as ExtraSection[])
    : Object.entries((options.extra ?? {}) as Record<string, string>).map(([id, text]) => ({ id, text }));
  const seen = new Set(sections.map((s) => s.id));
  for (const x of extras) {
    if (seen.has(x.id))
      throw new ContextError(
        "context.section_duplicate",
        `Extra section id "${x.id}" is used twice or collides with a built-in section.`,
      );
    seen.add(x.id);
    const text = normalizeText(x.text);
    sections.push({
      id: x.id,
      tier: "turn",
      tokens: count(text),
      text,
      required: x.truncate === false,
      priority: x.priority ?? 50,
    });
  }

  // ---- counted-only sections
  if (options.messages === undefined) {
    for (const e of entries) {
      if (e.tier === "transcript")
        sections.push({
          id: `skill:${e.name}`,
          tier: "transcript",
          tokens: e.tokens,
          required: true,
          priority: reg.get(e.name).priority,
        });
    }
    // Instructions of skills since evicted or unloaded are still in the conversation.
    if (view.sentTokens > 0) sections.push({ id: "sent", tier: "transcript", tokens: view.sentTokens, required: true });
  } else {
    sections.push({ id: "messages", tier: "request", tokens: count(serialize(options.messages)), required: true });
  }
  if (input !== undefined) sections.push({ id: "input", tier: "request", tokens: count(input), required: true });
  sections.push({ id: "tools", tier: "request", tokens: derived.toolsTokens, required: true });

  // ---- fit to budget
  const total = () => sections.reduce((s, x) => s + x.tokens, 0);
  const limit = budget?.input_tokens;
  const caps = budget?.sections ?? {};
  const overBy = () => (limit === undefined ? 0 : total() - limit);
  const find = (id: string) => sections.findIndex((s) => s.id === id);
  const cut = (i: number, cap: number) => {
    const sec = sections[i] as Section;
    const text = truncateText(sec.text as string, cap, count);
    const tokens = count(text);
    if (tokens >= sec.tokens) return;
    note(sec.id, "truncated", sec.tokens - tokens);
    sections[i] = { ...sec, text, tokens };
  };
  const drop = (i: number) => {
    const sec = sections[i] as Section;
    note(sec.id, "dropped", sec.tokens);
    sections.splice(i, 1);
  };
  const flexible = extras
    .map((x, i) => ({ x, i }))
    .filter(({ x }) => x.truncate !== false)
    .sort((a, b) => (a.x.priority ?? 50) - (b.x.priority ?? 50) || a.i - b.i)
    .map(({ x }) => x.id);
  for (const id of flexible) {
    const cap = caps[id];
    const i = find(id);
    if (cap === undefined || (sections[i] as Section).tokens <= cap) continue;
    if (cap >= MIN_TRUNCATE) cut(i, cap);
    else drop(i);
  }
  for (const id of flexible) {
    if (overBy() <= 0) break;
    const i = find(id);
    if (i < 0) continue;
    const target = (sections[i] as Section).tokens - overBy();
    if (target >= MIN_TRUNCATE) cut(i, target);
    else drop(i);
  }
  for (const id of flexible) {
    if (overBy() <= 0) break;
    const i = find(id);
    if (i >= 0) drop(i);
  }
  const catalogOver = () =>
    catalogIdx >= 0 && caps.catalog !== undefined && (sections[catalogIdx] as Section).tokens > caps.catalog;
  if (catalogIdx >= 0 && !plan.searchMode && (overBy() > 0 || catalogOver())) {
    const levels = new Map<string, CatalogLevel>();
    const order = [...plan.loadable].sort((a, b) => a.priority - b.priority || (a.name < b.name ? -1 : 1));
    for (const level of ["sentence", "name"] as const) {
      for (const s of order) {
        if (overBy() <= 0 && !catalogOver()) break;
        levels.set(s.name, level);
        const sec = sections[catalogIdx] as Section;
        const text = `${renderCatalog(plan.loadable, levels)}\n${catalogUsage(opts.toolName)}`;
        const tokens = count(text);
        if (tokens < sec.tokens) {
          note(`catalog:${s.name}`, level === "sentence" ? "shortened" : "name_only", sec.tokens - tokens);
          sections[catalogIdx] = { ...sec, text, tokens };
        }
      }
    }
  }

  // ---- report
  const used = total();
  const report: Record<string, { used: number; limit: number; ok: boolean }> = {};
  for (const [id, cap] of Object.entries(caps)) {
    const u = sections
      .filter((s) => (id === "skills" ? s.id.startsWith("skill:") : s.id === id || s.id.startsWith(`${id}:`)))
      .reduce((a, s) => a + s.tokens, 0);
    report[id] = { used: u, limit: cap, ok: u <= cap };
  }
  const ok = (limit === undefined || used <= limit) && Object.values(report).every((s) => s.ok);
  const budgetReport: BudgetReport = {
    input_tokens: limit,
    used,
    remaining: limit === undefined ? undefined : limit - used,
    ok,
    scope: options.messages === undefined ? "context" : "request",
    sections: report,
    toString: () =>
      limit === undefined
        ? `${fmt(used)} tokens (no budget)`
        : `${fmt(used)} / ${fmt(limit)} tokens (${ok ? "ok" : "over"})`,
  };

  // ---- system text, cache breakpoints and prefix digests
  const system = sections
    .filter((s) => s.text)
    .map((s) => s.text)
    .join("\n\n");
  const statics = sections.filter((s) => s.tier === "static");
  const sessionTier = sections.filter((s) => s.tier === "session");
  const appendOnly = expose === "bound" || expose === "auto";
  const stableTools = [...plan.builtins.map((b) => b.name), ...reg.ambient];
  for (const e of plan.statics) stableTools.push(...reg.get(e.name).tools);
  const declared = appendOnly ? unique(stableTools) : unique([...stableTools, ...plan.bindable]);
  const staticText = statics
    .filter((s) => s.text)
    .map((s) => s.text)
    .join("\n\n");
  const byText = memoOf(STATIC_DIGESTS, plan);
  let staticDigest = byText.get(staticText);
  if (staticDigest === undefined) {
    staticDigest = jcsDigest({ system: staticText, tools: declared.map(schemaOf) });
    byText.set(staticText, staticDigest);
  }
  const chain = [staticDigest];
  const links = memoOf(CHAIN_DIGESTS, plan);
  for (const s of sessionTier) {
    const skill = reg.get(s.id.slice("skill:".length));
    const prev = chain[chain.length - 1] as string;
    const key = `${prev}\u0000${skill.name}`;
    let d = links.get(key);
    if (d === undefined) {
      d = jcsDigest({ prev, text: s.text, tools: appendOnly ? skill.tools.map(schemaOf) : [] });
      if (links.size > 10_000) links.clear();
      links.set(key, d);
    }
    chain.push(d);
  }
  for (const e of entries) if (e.tier === "session") stableTools.push(...reg.get(e.name).tools);

  return new Prompt({
    sections,
    system,
    tools: visible.map((n) => index.get(n) as Tool),
    toolNames: visible,
    stableToolNames: unique(stableTools),
    deferredToolNames: deferredNames,
    deferredTools: deferredNames.map((n) => index.get(n) as Tool),
    expose,
    tokens: used,
    budget: budgetReport,
    breakpoints: [statics.at(-1)?.id, sessionTier.at(-1)?.id].filter((x): x is string => x !== undefined),
    prefix: { static: staticDigest, session: chain[chain.length - 1] as string, chain },
    dropped: [...dropped.values()],
    input,
    messages: options.messages,
    counter: opts.counter.name,
    session,
  });
}

function memoOf(store: WeakMap<object, Map<string, string>>, key: object): Map<string, string> {
  let m = store.get(key);
  if (!m) {
    m = new Map();
    store.set(key, m);
  }
  return m;
}

function unique(names: readonly string[]): string[] {
  return [...new Set(names)];
}

/** Messages as counted: `stableJson`, or `JSON.stringify` for values stableJson rejects (class instances). */
function serialize(messages: readonly unknown[]): string {
  try {
    return stableJson(messages);
  } catch {
    return JSON.stringify(messages) ?? "";
  }
}
