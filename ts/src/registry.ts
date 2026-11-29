import { RESOURCE_TOOL, SEARCH_TOOL, skillBlock, skillSection } from "./builtins.js";
import { catalogEntry } from "./catalog.js";
import {
  type ContextConfig,
  defined,
  envConfig,
  loadConfig,
  type ResolvedOptions,
  type SessionOptions,
  toBudget,
} from "./config.js";
import { didYouMean, jcsDigest, SpecError, type SpecIssue, type Tool } from "./core.js";
import { ContextError, SkillNotFound } from "./errors.js";
import { type LintIssue, type LintOptions, lintRegistry } from "./lint.js";
import { resolveRouter } from "./routers/router.js";
import { Session, type SessionInit, sessionTexts } from "./session.js";
import { defineSkill, parseSkill, type Skill, type SkillInit } from "./skill.js";
import { fromDir, inline, type RawSkill, type SkillSource } from "./source.js";
import { countTool, memoized, resolveCounter, type TokenCounter, type ToolSchema, toolText } from "./tokens/counter.js";

/** Options for `loadSkills` and `new SkillRegistry`. Session options set the defaults for every session. */
export interface RegistryOptions extends SessionOptions {
  /** Tools skills may bind. Identity is `Tool.name`; a record's keys must equal the names. */
  tools?: readonly Tool[] | Readonly<Record<string, Tool>>;
  /** Tools visible in every session regardless of loaded skills. */
  ambient?: readonly string[];
  /** What to do with a tool no skill binds: error (default) or treat it as ambient. */
  unbound?: "error" | "ambient";
  /** Lenient loading for third-party folders: problems become warnings where the Agent Skills guide allows. */
  strict?: boolean;
  /** Two skills with one name across sources: error (default) or the later source wins. */
  onConflict?: "error" | "last_wins";
}

/** Options only `loadSkills` takes: where config comes from. */
export interface LoadOptions extends RegistryOptions {
  /**
   * `true` searches the working directory for `viewport.config.*`, a string names the file, `false` skips it. Default:
   * search only when no skills path is passed, since the file runs as code and can widen where skills come from.
   */
  config?: boolean | string;
  /** Directory to search for the config file and resolve default paths against. Default `process.cwd()`. */
  cwd?: string;
  /** Scan `.agents/skills` and `.claude/skills` too (project, then user). Default from config, else `none`. */
  discover?: "none" | "agents";
  /** Environment to read `VIEWPORT_CONTEXT_*` from. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

/** Token counts for one skill, from the registry's counter. */
export interface SkillTokens {
  /** The full catalog entry. */
  readonly catalog: number;
  /** The instructions alone (what `budget` limits). */
  readonly instructions: number;
  /** Every tool the skill binds. */
  readonly tools: number;
}

interface Internals {
  readonly skills: ReadonlyMap<string, Skill>;
  readonly names: readonly string[];
  readonly tools: ReadonlyMap<string, Tool>;
  readonly owners: ReadonlyMap<string, readonly string[]>;
  readonly ambient: readonly string[];
  readonly sources: ReadonlyMap<string, SkillSource>;
  readonly warnings: readonly SpecIssue[];
  readonly closures: Map<string, readonly string[]>;
  digest?: string;
}

const SOURCE_DEFAULT = "skills";
const TOOL_TOKENS = new WeakMap<TokenCounter, WeakMap<Tool, number>>();

/**
 * Load skills from folders or sources, apply config (arguments > environment > `viewport.config.*` > defaults),
 * validate them against the tools they bind, and warm the counter.
 *
 *     const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund], budget: 8_000 });
 *     const skills = await loadSkills(); // skills/ and settings from viewport.config.ts and VIEWPORT_CONTEXT_*
 */
export async function loadSkills(
  from?: string | SkillSource | ReadonlyArray<string | SkillSource>,
  options: LoadOptions = {},
): Promise<SkillRegistry> {
  const { config, cwd, env, discover: discoverArg, ...explicit } = options;
  // A config file runs as code (viewport.config.ts) and can widen where skills come from, so it is read only when you
  // ask: by passing no skills path (convention mode), `config: true`, or a file.
  const readConfig = config === undefined ? from === undefined : config !== false;
  const file: ContextConfig = !readConfig
    ? {}
    : (await loadConfig({ ...(cwd !== undefined && { cwd }), ...(typeof config === "string" && { file: config }) }))
        .context;
  const environment = envConfig(env);
  const { skills: fileSkills, discover: fileDiscover, ...fileOptions } = file;
  const { skills: envSkills, ...envOptions } = environment;
  const discover = discoverArg ?? fileDiscover ?? "none";
  const configured = typeof fileSkills === "string" ? [fileSkills] : fileSkills;
  const list = from === undefined ? (envSkills ?? configured ?? [SOURCE_DEFAULT]) : Array.isArray(from) ? from : [from];
  const usingDefault = from === undefined && envSkills === undefined && configured === undefined;
  const sources: SkillSource[] = (list as ReadonlyArray<string | SkillSource>).map((s) =>
    typeof s === "string" ? fromDir(resolvePath(cwd, s), { optional: usingDefault && discover === "agents" }) : s,
  );
  if (discover === "agents") sources.push(...(await discovered(cwd)));
  const entries: Entry[] = [];
  for (const source of sources) for (const entry of await source.read()) entries.push({ source, entry });
  const merged: RegistryOptions = { ...defined(fileOptions), ...defined(envOptions), ...defined(explicit) };
  const counter = memoized(
    resolveCounter(merged.counter, { factories: merged.counters ?? {}, clients: merged.clients ?? {} }),
  );
  // Warm before building: building counts per-skill budgets, and remote counters need their counts first.
  if (counter.warm) await counter.warm(textsOf(entries, merged));
  const registry = build(entries, { ...merged, counter });
  if (counter.warm) await counter.warm([...toolTexts(registry), ...sessionTexts(registry)]);
  return registry;
}

function resolvePath(cwd: string | undefined, p: string): string {
  if (cwd === undefined || p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p)) return p;
  return `${cwd.replace(/[\\/]+$/, "")}/${p}`;
}

/** The cross-client skill folders (agentskills.io client guide): project first, then user. */
async function discovered(cwd: string | undefined): Promise<SkillSource[]> {
  const os = await import("node:os");
  const path = await import("node:path");
  const base = cwd ?? process.cwd();
  return [
    path.join(base, ".agents", "skills"),
    path.join(base, ".claude", "skills"),
    path.join(os.homedir(), ".agents", "skills"),
    path.join(os.homedir(), ".claude", "skills"),
  ].map((d) => fromDir(d, { optional: true, shadowable: true }));
}

/** Every text a remote counter should count before the registry is built: instructions, skills, catalog lines. */
function textsOf(entries: readonly Entry[], options: RegistryOptions): string[] {
  const out: string[] = [];
  if (options.instructions) out.push(options.instructions);
  for (const { entry } of entries) {
    if ("kind" in entry) {
      const r = parseSkill(entry.text, { file: entry.file, resources: entry.resources, strict: false });
      if (r.skill) out.push(...skillTexts(r.skill));
    } else if ("hash" in entry) out.push(...skillTexts(entry));
  }
  return out;
}

function skillTexts(s: Skill): string[] {
  return [
    s.instructions,
    skillBlock(s),
    skillSection(s),
    catalogEntry(s),
    catalogEntry(s, "sentence"),
    catalogEntry(s, "name"),
  ];
}

type Entry = { source: SkillSource; entry: RawSkill | Skill | SkillInit };

/**
 * An immutable, validated set of skills, the tools they bind, and session defaults. Build it once at startup and
 * share it across requests; `session()` gives each conversation its own state.
 *
 *     const skills = new SkillRegistry([defineSkill({ name: "voice", description: "Tone." })], { budget: 4_000 });
 *     const session = skills.session();
 */
export class SkillRegistry implements Iterable<Skill> {
  /** Resolved session defaults. */
  declare readonly options: ResolvedOptions;

  /** Build a registry from skills defined in code. Validates synchronously; reads no config file. */
  constructor(skills: ReadonlyArray<Skill | SkillInit>, options: RegistryOptions = {}) {
    const source = inline(skills);
    const built = build(
      skills.map((entry) => ({ source, entry })),
      options,
    );
    adopt(this, internalsOf(built), built.options);
  }

  /** Skill names, sorted. */
  get names(): readonly string[] {
    return internalsOf(this).names;
  }

  /** Number of skills. */
  get size(): number {
    return internalsOf(this).names.length;
  }

  /** Skills in name order. */
  [Symbol.iterator](): Iterator<Skill> {
    const s = internalsOf(this).skills;
    return internalsOf(this)
      .names.map((n) => s.get(n) as Skill)
      [Symbol.iterator]();
  }

  /** True if a skill has this name. */
  has(name: string): boolean {
    return internalsOf(this).skills.has(name);
  }

  /** The skill with this name. Throws `SkillNotFound` (with a did-you-mean) for unknown names. */
  get(name: string): Skill {
    const s = internalsOf(this).skills.get(name);
    if (!s) throw new SkillNotFound(name, didYouMean(name, internalsOf(this).names));
    return s;
  }

  /** Every tool the registry knows, by name. */
  get tools(): ReadonlyMap<string, Tool> {
    return internalsOf(this).tools;
  }

  /** Tools visible in every session, sorted. */
  get ambient(): readonly string[] {
    return internalsOf(this).ambient;
  }

  /** Skills that bind a tool, sorted. Empty for ambient tools. */
  ownersOf(tool: string): readonly string[] {
    return internalsOf(this).owners.get(tool) ?? [];
  }

  /** Warnings collected while loading (lenient mode, shadowed skills). */
  get warnings(): readonly SpecIssue[] {
    return internalsOf(this).warnings;
  }

  /** Token counts for a skill with the given counter (default: the registry's). */
  tokens(name: string, counter: TokenCounter = this.options.counter): SkillTokens {
    const s = this.get(name);
    return {
      catalog: counter.count(catalogEntry(s)),
      instructions: counter.count(s.instructions),
      tools: s.tools.reduce((sum, t) => sum + this.toolTokens(t, counter), 0),
    };
  }

  /** Tokens of one tool definition with the given counter. Memoized per counter. */
  toolTokens(name: string, counter: TokenCounter = this.options.counter): number {
    const tool = internalsOf(this).tools.get(name);
    if (!tool) throw new ContextError("context.tool_unknown", `Unknown tool "${name}".`);
    // Memoized per (counter, tool object), process-wide: every tenant registry sharing a pack's tools shares the
    // counts. Keyed on immutable objects, never on per-tenant state.
    let m = TOOL_TOKENS.get(counter);
    if (!m) {
      m = new WeakMap();
      TOOL_TOKENS.set(counter, m);
    }
    const hit = m.get(tool);
    if (hit !== undefined) return hit;
    const n = countTool(counter, toolSchema(tool));
    m.set(tool, n);
    return n;
  }

  /** Skills to load before `name`, then `name`, in dependency order (depth first, `requires` order). */
  closure(name: string): readonly string[] {
    const i = internalsOf(this);
    let hit = i.closures.get(name);
    if (!hit) {
      const out: string[] = [];
      const seen = new Set<string>();
      const visit = (n: string) => {
        if (seen.has(n)) return;
        seen.add(n);
        for (const dep of this.get(n).requires) visit(dep);
        out.push(n);
      };
      visit(name);
      hit = out;
      i.closures.set(name, hit);
    }
    return hit;
  }

  /**
   * A new registry with the same skills and tools and different session defaults. Validates the names it is given.
   *
   *     const small = skills.configure({ budget: 4_000, expose: "deferred" });
   */
  configure(options: SessionOptions): SkillRegistry {
    const i = internalsOf(this);
    const r = Object.create(SkillRegistry.prototype) as SkillRegistry;
    adopt(r, i, resolve({ ...this.options, ...defined(options) }, i, this.options.allow));
    return r;
  }

  /**
   * A new registry with this one's skills plus more: a tenant's own skills on top of a shared pack. Base skills are
   * the same immutable values (parsed once, never re-read), tools and session defaults carry over, and `options`
   * override defaults for the new registry. A skill with a base skill's name is an error unless
   * `onConflict: "last_wins"` (the tenant's version replaces the pack's). Only what is new is validated, so a tenant
   * skill can require pack skills and bind pack tools (under a pack `allow`, only tools a granted pack skill binds). For the same skills with different defaults
   * (a tenant's `allow` list or budget), `configure()` is cheaper: it shares everything.
   *
   *     const pack = await loadSkills("packs/support-v3", { tools });
   *     const acme = pack.extend({ skills: acmeSkills, tools: [acmeCrm] }, { allow: ["refunds", "acme-voice"] });
   */
  extend(
    more: { skills?: ReadonlyArray<Skill | SkillInit>; tools?: readonly Tool[] } = {},
    options: SessionOptions & { onConflict?: "error" | "last_wins"; ambient?: readonly string[] } = {},
  ): SkillRegistry {
    const { onConflict, ambient, ...session } = options;
    const internals = extendInternals(internalsOf(this), more, { onConflict, ambient });
    let resolved: ResolvedOptions;
    try {
      // A tenant can grant its own new skills, but never widen the pack's grant over pack skills.
      const ceiling = this.options.allow && [...this.options.allow, ...(more.skills ?? []).map((s) => s.name)];
      resolved = resolve({ ...this.options, ...defined(session) }, internals, ceiling);
    } catch (err) {
      if (err instanceof SpecError)
        throw new SpecError(err.issues, { code: "context.skills_invalid", subject: "skills" });
      throw err;
    }
    const over: SpecIssue[] = [];
    // Under a pack grant, a tenant skill binds only its own tools, ambient tools and tools a granted pack skill binds:
    // naming a tool only hidden pack skills bind would reach past the grant.
    const baseAllow = this.options.allow;
    if (baseAllow !== undefined) {
      // A tool already in the pack counts only through the pack (passing the same Tool object again adds nothing).
      const reachable = new Set((more.tools ?? []).map((t) => t.name).filter((n) => !this.tools.has(n)));
      for (const [name] of this.tools) if (this.ownersOf(name).length === 0) reachable.add(name);
      // Tools of granted pack skills the model can load (or that are always loaded): never a tool a trigger, router or
      // code-only skill gates.
      for (const s of this) {
        if (
          (s.loading === "model" || s.loading === "always") &&
          this.closure(s.name).every((n) => baseAllow.includes(n))
        )
          for (const t of s.tools) reachable.add(t);
      }
      for (const t of ambient ?? []) {
        if (!reachable.has(t)) {
          over.push({
            path: "ambient",
            code: "context.not_allowed",
            message: `ambient names "${t}", which only skills outside the pack's allow bind.`,
          });
        }
      }
      for (const s of more.skills ?? []) {
        for (const t of (internals.skills.get(s.name) as Skill).tools) {
          if (!reachable.has(t)) {
            over.push({
              path: "tools",
              code: "context.not_allowed",
              message: `Skill "${s.name}" binds "${t}", which only skills outside the pack's allow bind.`,
            });
          }
        }
      }
    }
    for (const s of more.skills ?? []) {
      const skill = internals.skills.get(s.name) as Skill;
      if (skill.budget === undefined) continue;
      const used = resolved.counter.count(skill.instructions);
      if (used > skill.budget) {
        over.push({
          path: "budget",
          code: "context.skill_over_budget",
          message: `Skill "${skill.name}" instructions are ${used} tokens (${resolved.counter.name}), over its budget of ${skill.budget}.`,
        });
      }
    }
    if (over.length > 0) throw new SpecError(over, { code: "context.skills_invalid", subject: "skills" });
    const r = Object.create(SkillRegistry.prototype) as SkillRegistry;
    adopt(r, internals, resolved);
    return r;
  }

  /**
   * Start a session (one conversation). Options override this registry's defaults for that session only.
   *
   *     const session = skills.session({ messages: history });
   */
  session(init: SessionInit = {}): Session {
    return new Session(this, init);
  }

  /**
   * Read a resource file of a skill, confined to the skill's directory. Throws `context.resource_unknown` for a path
   * the skill does not list.
   */
  async readResource(skill: string, path: string): Promise<string> {
    const s = this.get(skill);
    if (!s.resources.includes(path)) {
      throw new ContextError("context.resource_unknown", `Skill "${skill}" has no resource "${path}".`, {
        details: { resources: s.resources },
      });
    }
    const source = internalsOf(this).sources.get(skill);
    if (!source?.readResource) {
      throw new ContextError("context.resource_unavailable", `The source of skill "${skill}" cannot read resources.`);
    }
    return source.readResource(s, path);
  }

  /** `jcsDigest({ skills: [hash, ...] (name order), tools: [schema, ...] (name order) })`. Persisted session state records it. */
  get digest(): string {
    const i = internalsOf(this);
    if (i.digest === undefined) {
      i.digest = jcsDigest({
        skills: i.names.map((n) => (i.skills.get(n) as Skill).hash),
        tools: [...i.tools.keys()].sort().map((n) => toolSchema(i.tools.get(n) as Tool)),
      });
    }
    return i.digest;
  }

  /**
   * Problems as data: load warnings, plus checks that do not stop a load (long or nondeterministic instructions,
   * skills the model can never load) and, with `portable`, frontmatter a strict Agent Skills consumer rejects.
   *
   *     for (const issue of skills.lint({ portable: true })) console.log(issue.severity, issue.message);
   */
  lint(options: LintOptions = {}): LintIssue[] {
    return lintRegistry(this, options);
  }
}

const REGISTRY_INTERNALS = new WeakMap<SkillRegistry, Internals>();

function adopt(r: SkillRegistry, internals: Internals, options: ResolvedOptions): void {
  REGISTRY_INTERNALS.set(r, internals);
  Object.defineProperty(r, "options", { value: options, enumerable: true });
}

function internalsOf(r: SkillRegistry): Internals {
  const i = REGISTRY_INTERNALS.get(r);
  if (!i) throw new ContextError("context.registry_invalid", "Not a SkillRegistry.");
  return i;
}

/** The serializable part of a tool, as a provider sees it. */
export function toolSchema(tool: Tool): ToolSchema {
  return {
    name: tool.name,
    ...(tool.description !== undefined && { description: tool.description }),
    input_schema: tool.input_schema as Record<string, unknown>,
  };
}

/** @internal The texts of every tool, for warming remote counters. */
export function toolTexts(registry: SkillRegistry): string[] {
  return [...registry.tools.values()].map((t) => toolText(toolSchema(t)));
}

/**
 * Resolve and validate session options against a set of skills. Throws SpecError for unknown names. `ceiling` is the
 * grant of the registry these options derive from (`configure`, `extend`, a session's overrides): `allow` can narrow
 * it, never widen it, so the result is the intersection.
 */
function resolve(
  o: SessionOptions,
  i: Pick<Internals, "skills" | "names" | "tools">,
  ceiling?: readonly string[],
): ResolvedOptions {
  const issues: SpecIssue[] = [];
  // A registry tool named like a built-in would shadow it, and count as always bound (no guard).
  for (const reserved of [o.toolName ?? "load_skill", SEARCH_TOOL, RESOURCE_TOOL]) {
    if (i.tools.has(reserved)) {
      issues.push(
        toolIssue(reserved, `Tool name "${reserved}" is reserved for Context's built-in tool. Rename your tool.`),
      );
    }
  }
  if (o.toolName === SEARCH_TOOL || o.toolName === RESOURCE_TOOL) {
    issues.push({
      path: "toolName",
      code: "context.options_invalid",
      message: `toolName "${o.toolName}" is the name of another built-in tool. Choose a different name.`,
    });
  }
  for (const key of ["always", "required", "allow"] as const) {
    for (const n of o[key] ?? []) {
      if (!i.skills.has(n)) {
        const hint = didYouMean(n, i.names);
        issues.push({
          path: key,
          code: "context.skill_missing",
          message: `${key} names "${n}", which does not exist.${hint ? ` Did you mean "${hint}"?` : ""}`,
          ...(hint !== undefined && { suggestion: hint }),
        });
      }
    }
  }
  const allow =
    ceiling === undefined ? o.allow : o.allow === undefined ? ceiling : o.allow.filter((n) => ceiling.includes(n));
  // `allow` is the grant every load path honors, so an explicit `always` outside it (or needing a skill outside it)
  // is a contradiction, not a silent drop. A skill marked `loading: always` outside the grant is simply not loaded.
  if (allow && issues.length === 0) {
    for (const n of o.always ?? []) {
      const outside = closureOf(n, i.skills).find((d) => !allow.includes(d));
      if (outside !== undefined) {
        issues.push({
          path: "always",
          code: "context.not_allowed",
          message:
            outside === n
              ? `always names "${n}", which is outside allow.`
              : `always names "${n}", which requires "${outside}", outside allow.`,
        });
      }
    }
  }
  if (issues.length > 0) throw new SpecError(issues, { code: "context.options_invalid", subject: "session options" });
  // Only the explicit list: skills marked `loading: always` are read from the current skills when a plan is built, so
  // `extend` can replace one with a skill that is not `always`.
  const always = [...(o.always ?? [])];
  const counters = o.counters ?? {};
  const clients = o.clients ?? {};
  const catalogLimit = o.catalogLimit ?? 64;
  if (!Number.isInteger(catalogLimit) || catalogLimit < 0) {
    throw new ContextError("context.options_invalid", "catalogLimit must be a non-negative integer.");
  }
  return Object.freeze({
    budget: toBudget(o.budget),
    counter: memoized(resolveCounter(o.counter, { factories: counters, clients })),
    expose: o.expose ?? "auto",
    catalog: o.catalog ?? "system",
    catalogLimit,
    onOverBudget: o.onOverBudget ?? "evict",
    router: resolveRouter(o.router, o.routers ?? {}),
    always,
    required: [...(o.required ?? [])],
    allow: allow ? [...allow] : undefined,
    resources: o.resources ?? false,
    toolName: o.toolName ?? "load_skill",
    instructions: o.instructions ?? "",
    clients,
    counters,
    routers: o.routers ?? {},
    sink: o.sink,
    onEvent: o.onEvent,
  });
}

/** `name` and every skill it requires, transitively (order not significant). */
function closureOf(name: string, skills: ReadonlyMap<string, Skill>): string[] {
  const seen = new Set<string>();
  const visit = (n: string): void => {
    if (seen.has(n)) return;
    seen.add(n);
    for (const dep of skills.get(n)?.requires ?? []) visit(dep);
  };
  visit(name);
  return [...seen];
}

/** Validate everything and build the registry. Collects every problem into one SpecError. */
function build(entries: readonly Entry[], options: RegistryOptions): SkillRegistry {
  const issues: SpecIssue[] = [];
  const warnings: SpecIssue[] = [];
  const skills = new Map<string, Skill>();
  const sources = new Map<string, SkillSource>();
  const strict = options.strict ?? true;

  for (const { source, entry } of entries) {
    let skill: Skill | undefined;
    if ("kind" in entry && entry.kind === "raw") {
      const r = parseSkill(entry.text, {
        file: entry.file,
        dirName: entry.dirName,
        resources: entry.resources,
        strict,
        ...(entry.sidecar && { sidecar: entry.sidecar }),
      });
      issues.push(...r.issues);
      warnings.push(...r.warnings);
      skill = r.skill;
    } else if ("hash" in entry) {
      skill = entry as Skill;
    } else {
      try {
        skill = defineSkill(entry as SkillInit);
      } catch (err) {
        if (!(err instanceof SpecError)) throw err;
        issues.push(...err.issues);
      }
    }
    if (!skill) continue;
    const existing = skills.get(skill.name);
    if (existing) {
      const where = `${existing.location ?? sources.get(skill.name)?.label ?? "inline"} and ${skill.location ?? source.label}`;
      const located = skill.location !== undefined ? { file: skill.location } : {};
      if (source.shadowable) {
        warnings.push({
          path: "name",
          code: "context.skill_shadowed",
          message: `Skill "${skill.name}" is defined twice (${where}); the first one is used.`,
          ...located,
        });
        continue;
      }
      if (options.onConflict !== "last_wins") {
        issues.push({
          path: "name",
          code: "context.skill_duplicate",
          message: `Skill "${skill.name}" is defined twice (${where}). Rename one, or pass onConflict: "last_wins".`,
          ...located,
        });
        continue;
      }
    }
    skills.set(skill.name, skill);
    sources.set(skill.name, source);
  }

  // Tools
  const tools = new Map<string, Tool>();
  const given = options.tools ?? [];
  const pairs: Array<[string | undefined, Tool]> = Array.isArray(given)
    ? (given as readonly Tool[]).map((t) => [undefined, t])
    : Object.entries(given as Record<string, Tool>);
  for (const [key, t] of pairs) {
    if (key !== undefined && key !== t.name) {
      issues.push(
        toolIssue(key, `Tool record key "${key}" does not match the tool's name "${t.name}". Keys are wire names.`),
      );
    }
    if (tools.has(t.name)) issues.push(toolIssue(t.name, `Tool "${t.name}" is passed twice.`));
    tools.set(t.name, t);
  }

  const names = [...skills.keys()].sort();
  const owners = new Map<string, string[]>();
  for (const n of names) {
    const s = skills.get(n) as Skill;
    const located = s.location !== undefined ? { file: s.location } : {};
    s.tools.forEach((t, idx) => {
      if (!tools.has(t)) {
        const hint = didYouMean(t, tools.keys());
        issues.push({
          path: `tools[${idx}]`,
          code: "context.tool_missing",
          message: `Skill "${n}" binds tool "${t}", which was not passed to loadSkills.${hint ? ` Did you mean "${hint}"?` : ""}`,
          ...(hint !== undefined && { suggestion: hint }),
          ...located,
        });
      }
      const list = owners.get(t) ?? [];
      list.push(n);
      owners.set(t, list);
    });
    s.requires.forEach((dep, idx) => {
      if (!skills.has(dep)) {
        const hint = didYouMean(dep, names);
        issues.push({
          path: `requires[${idx}]`,
          code: "context.skill_missing",
          message: `Skill "${n}" requires "${dep}", which does not exist.${hint ? ` Did you mean "${hint}"?` : ""}`,
          ...(hint !== undefined && { suggestion: hint }),
          ...located,
        });
      }
    });
  }
  const cycle = findCycle(skills);
  if (cycle) {
    issues.push({
      path: "requires",
      code: "context.requires_cycle",
      message: `requires has a cycle: ${cycle.join(" -> ")}.`,
    });
  }

  const ambient = [...(options.ambient ?? [])];
  for (const a of ambient)
    if (!tools.has(a)) issues.push(toolIssue(a, `Ambient tool "${a}" was not passed to loadSkills.`));
  for (const t of [...tools.keys()].sort()) {
    if (owners.has(t) || ambient.includes(t)) continue;
    if (options.unbound === "ambient") ambient.push(t);
    else {
      issues.push(
        toolIssue(
          t,
          `Tool "${t}" is not bound by any skill. Add it to a skill's tools, list it in ambient, or pass unbound: "ambient".`,
        ),
      );
    }
  }
  ambient.sort();

  const internals: Internals = {
    skills,
    names,
    tools,
    owners,
    ambient,
    sources,
    warnings,
    closures: new Map(),
  };
  let resolved: ResolvedOptions | undefined;
  if (issues.length === 0) {
    try {
      resolved = resolve(options, internals);
    } catch (err) {
      if (!(err instanceof SpecError)) throw err;
      issues.push(...err.issues);
    }
  }

  // Per-skill instruction budgets, counted with the registry's counter.
  if (resolved) {
    for (const n of names) {
      const s = skills.get(n) as Skill;
      if (s.budget === undefined) continue;
      const used = resolved.counter.count(s.instructions);
      if (used > s.budget) {
        issues.push({
          path: "budget",
          code: "context.skill_over_budget",
          message: `Skill "${n}" instructions are ${used} tokens (${resolved.counter.name}), over its budget of ${s.budget}.`,
          ...(s.location !== undefined && { file: s.location }),
        });
      }
    }
  }
  if (issues.length > 0 || !resolved)
    throw new SpecError(issues, { code: "context.skills_invalid", subject: "skills" });
  const r = Object.create(SkillRegistry.prototype) as SkillRegistry;
  adopt(r, internals, resolved);
  return r;
}

function toolIssue(name: string, message: string): SpecIssue {
  return { path: `tools.${name}`, code: "context.tool_invalid", message };
}

/**
 * A read-only map over a shared base map plus a few own entries (which win). Tenant registries built with `extend`
 * hold only their own skills, tools and owner lists; everything else is the pack's, shared by reference.
 */
class Layered<K, V> implements ReadonlyMap<K, V> {
  readonly size: number;
  constructor(
    private readonly base: ReadonlyMap<K, V>,
    private readonly own: ReadonlyMap<K, V>,
  ) {
    let added = 0;
    for (const k of own.keys()) if (!base.has(k)) added++;
    this.size = base.size + added;
  }
  get(k: K): V | undefined {
    return this.own.has(k) ? this.own.get(k) : this.base.get(k);
  }
  has(k: K): boolean {
    return this.own.has(k) || this.base.has(k);
  }
  *entries(): MapIterator<[K, V]> {
    for (const [k, v] of this.base) yield [k, this.own.has(k) ? (this.own.get(k) as V) : v];
    for (const [k, v] of this.own) if (!this.base.has(k)) yield [k, v];
  }
  *keys(): MapIterator<K> {
    for (const [k] of this.entries()) yield k;
  }
  *values(): MapIterator<V> {
    for (const [, v] of this.entries()) yield v;
  }
  forEach(fn: (value: V, key: K, map: ReadonlyMap<K, V>) => void): void {
    for (const [k, v] of this.entries()) fn(v, k, this);
  }
  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.entries();
  }
}

/** Internals for `extend`: validate only what is new, share the rest of the base by reference. */
function extendInternals(
  base: Internals,
  more: { skills?: ReadonlyArray<Skill | SkillInit>; tools?: readonly Tool[] },
  options: { onConflict: "error" | "last_wins" | undefined; ambient: readonly string[] | undefined },
): Internals {
  const issues: SpecIssue[] = [];
  const source = inline(more.skills ?? []);
  const ownSkills = new Map<string, Skill>();
  for (const entry of more.skills ?? []) {
    let skill: Skill;
    try {
      skill = "hash" in entry ? (entry as Skill) : defineSkill(entry as SkillInit);
    } catch (err) {
      if (!(err instanceof SpecError)) throw err;
      issues.push(...err.issues);
      continue;
    }
    if (ownSkills.has(skill.name) || (base.skills.has(skill.name) && options.onConflict !== "last_wins")) {
      issues.push({
        path: "name",
        code: "context.skill_duplicate",
        message: `Skill "${skill.name}" is defined twice (the base registry and extend). Rename one, or pass onConflict: "last_wins".`,
      });
      continue;
    }
    ownSkills.set(skill.name, skill);
  }
  const ownTools = new Map<string, Tool>();
  for (const t of more.tools ?? []) {
    if (ownTools.has(t.name) || (base.tools.has(t.name) && base.tools.get(t.name) !== t)) {
      issues.push(toolIssue(t.name, `Tool "${t.name}" is passed twice.`));
      continue;
    }
    if (!base.tools.has(t.name)) ownTools.set(t.name, t);
  }
  const skills: ReadonlyMap<string, Skill> = ownSkills.size ? new Layered(base.skills, ownSkills) : base.skills;
  const tools: ReadonlyMap<string, Tool> = ownTools.size ? new Layered(base.tools, ownTools) : base.tools;
  const added = [...ownSkills.keys()].filter((n) => !base.skills.has(n));
  const names = added.length ? [...base.names, ...added].sort() : base.names;

  // Owner lists change only for tools of new or replaced skills.
  const affected = new Set<string>();
  for (const s of ownSkills.values()) for (const t of s.tools) affected.add(t);
  for (const n of ownSkills.keys()) for (const t of base.skills.get(n)?.tools ?? []) affected.add(t);
  const ownOwners = new Map<string, string[]>();
  for (const t of affected)
    ownOwners.set(
      t,
      names.filter((n) => (skills.get(n) as Skill).tools.includes(t)),
    );
  const owners: ReadonlyMap<string, readonly string[]> = ownOwners.size
    ? new Layered(base.owners, ownOwners)
    : base.owners;

  for (const s of ownSkills.values()) {
    s.tools.forEach((t, idx) => {
      if (!tools.has(t)) {
        const hint = didYouMean(t, tools.keys());
        issues.push({
          path: `tools[${idx}]`,
          code: "context.tool_missing",
          message: `Skill "${s.name}" binds tool "${t}", which was not passed to extend or the base registry.${hint ? ` Did you mean "${hint}"?` : ""}`,
          ...(hint !== undefined && { suggestion: hint }),
        });
      }
    });
    s.requires.forEach((dep, idx) => {
      if (!skills.has(dep)) {
        const hint = didYouMean(dep, names);
        issues.push({
          path: `requires[${idx}]`,
          code: "context.skill_missing",
          message: `Skill "${s.name}" requires "${dep}", which does not exist.${hint ? ` Did you mean "${hint}"?` : ""}`,
          ...(hint !== undefined && { suggestion: hint }),
        });
      }
    });
  }
  if (ownSkills.size) {
    const cycle = findCycle(skills);
    if (cycle) {
      issues.push({
        path: "requires",
        code: "context.requires_cycle",
        message: `requires has a cycle: ${cycle.join(" -> ")}.`,
      });
    }
  }
  const extraAmbient = options.ambient ?? [];
  for (const a of extraAmbient)
    if (!tools.has(a)) issues.push(toolIssue(a, `Ambient tool "${a}" is not a tool of this registry.`));
  const ambient = extraAmbient.length ? [...new Set([...base.ambient, ...extraAmbient])].sort() : base.ambient;
  for (const t of [...ownTools.keys(), ...affected]) {
    if ((owners.get(t)?.length ?? 0) > 0 || ambient.includes(t)) continue;
    issues.push(
      toolIssue(t, `Tool "${t}" is not bound by any skill. Add it to a skill's tools, or list it in ambient.`),
    );
  }
  if (issues.length > 0) throw new SpecError(issues, { code: "context.skills_invalid", subject: "skills" });
  const ownSources = new Map<string, SkillSource>([...ownSkills.keys()].map((n) => [n, source]));
  return {
    skills,
    names,
    tools,
    owners,
    ambient,
    sources: ownSources.size ? new Layered(base.sources, ownSources) : base.sources,
    warnings: base.warnings,
    closures: new Map(),
  };
}

function findCycle(skills: ReadonlyMap<string, Skill>): string[] | undefined {
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const visit = (n: string): string[] | undefined => {
    if (state.get(n) === 2) return undefined;
    if (state.get(n) === 1) return [...stack.slice(stack.indexOf(n)), n];
    state.set(n, 1);
    stack.push(n);
    for (const d of skills.get(n)?.requires ?? []) {
      if (!skills.has(d)) continue;
      const c = visit(d);
      if (c) return c;
    }
    stack.pop();
    state.set(n, 2);
    return undefined;
  };
  for (const n of [...skills.keys()].sort()) {
    const c = visit(n);
    if (c) return c;
  }
  return undefined;
}
