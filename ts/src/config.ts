import { didYouMean, type Sink, SpecError, type SpecIssue } from "./core.js";
import { ContextError } from "./errors.js";
import type { ContextEventListener } from "./events.js";
import type { Router, RouterFactory } from "./routers/router.js";
import type { CounterClients, CounterFactory, TokenCounter } from "./tokens/counter.js";

/** How unloaded tools reach the provider. `auto` lets each renderer pick its provider's best mode. */
export type Expose = "auto" | "bound" | "deferred" | "allowed";

/**
 * Input-token limits for one assembled request: core Budget `input_tokens` plus per-section caps. Wire shape,
 * snake_case. Section ids: `instructions`, `catalog`, `skills`, `tools`, `messages`, `input`, or a custom section id.
 *
 *     { input_tokens: 16_000, sections: { catalog: 1_500, skills: 6_000 } }
 */
export interface ContextBudget {
  readonly input_tokens?: number;
  readonly sections?: Readonly<Record<string, number>>;
}

/** Settings a session uses. Registry values are defaults; `skills.session({...})` overrides them per conversation. */
export interface SessionOptions {
  /** A number means `{ input_tokens: n }`. Without a budget, prompts still report token counts. */
  budget?: number | ContextBudget;
  /** A counter, or a registered name: `estimate` (default), `tiktoken:o200k_base`, `anthropic:<model>`, ... */
  counter?: string | TokenCounter;
  expose?: Expose;
  /** Where the skill catalog goes: the system prompt (default) or the load_skill tool description. */
  catalog?: "system" | "tool";
  /** Above this many loadable skills, the catalog switches to search mode. Default 64. */
  catalogLimit?: number;
  /** What a load that does not fit does: evict older model, router and trigger loads (default), or return `over_budget`. */
  onOverBudget?: "reject" | "evict";
  /** A router, or a registered name (`keyword`, `keyword:3`). */
  router?: Router | string;
  /** Skills loaded into the static prefix of every session (in addition to `loading: always`). */
  always?: readonly string[];
  /** Skills that are never evicted once loaded. */
  required?: readonly string[];
  /**
   * If set, the grant: only these skills load, by any path (model, code, triggers, router, `always`, restored state),
   * and only if everything they require is in it too. A session or a `configure`d registry can only narrow the grant
   * it derives from (intersection); `extend` can add only its own new skills.
   */
  allow?: readonly string[];
  /** Enable the read_skill_resource tool. */
  resources?: boolean;
  /** Name of the loading tool. Default `load_skill`. */
  toolName?: string;
  /** Base instructions, first in the system prompt. */
  instructions?: string;
  /** Clients for remote counters named in `counter` (`anthropic:<model>`, ...). */
  clients?: CounterClients;
  /** Counters registered by name for this registry (`counter: "mine"`). */
  counters?: Readonly<Record<string, CounterFactory>>;
  /** Routers registered by name for this registry (`router: "mine"`). */
  routers?: Readonly<Record<string, RouterFactory>>;
  /** Deliver events here instead of the ambient sink. */
  sink?: Sink;
  /** Also call this for every event. */
  onEvent?: ContextEventListener;
}

/** Session settings after defaults, config and environment are applied. */
export interface ResolvedOptions {
  readonly budget: ContextBudget | undefined;
  readonly counter: TokenCounter;
  readonly expose: Expose;
  readonly catalog: "system" | "tool";
  readonly catalogLimit: number;
  readonly onOverBudget: "reject" | "evict";
  readonly router: Router | undefined;
  readonly always: readonly string[];
  readonly required: readonly string[];
  readonly allow: readonly string[] | undefined;
  readonly resources: boolean;
  readonly toolName: string;
  readonly instructions: string;
  readonly clients: CounterClients;
  readonly counters: Readonly<Record<string, CounterFactory>>;
  readonly routers: Readonly<Record<string, RouterFactory>>;
  readonly sink: Sink | undefined;
  readonly onEvent: ContextEventListener | undefined;
}

/** @internal A number or a ContextBudget to a ContextBudget. Validates both shapes. */
export function toBudget(b: number | ContextBudget | undefined): ContextBudget | undefined {
  if (b === undefined) return undefined;
  const bad = (what: string) =>
    new ContextError("context.budget_invalid", `budget: ${what} must be a non-negative integer.`);
  const check = (n: unknown, what: string) => {
    if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw bad(what);
  };
  if (typeof b === "number") {
    check(b, "the token count");
    return { input_tokens: b };
  }
  if (b.input_tokens !== undefined) check(b.input_tokens, "input_tokens");
  for (const [id, cap] of Object.entries(b.sections ?? {})) check(cap, `sections.${id}`);
  return b;
}

/** @internal Drop keys whose value is undefined, so `{ budget: undefined }` never overrides a default. */
export function defined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as Partial<T>;
}

// ---------------------------------------------------------------------------------------------- config file

/** The `context` key of `viewport.config.ts`. Paths resolve relative to the config file. */
export interface ContextConfig extends Omit<SessionOptions, "sink" | "onEvent"> {
  /** Skill directories. Default `["skills"]`. */
  skills?: string | readonly string[];
  /** Also scan the cross-client locations `.agents/skills` and `.claude/skills` (project, then user). Default `none`. */
  discover?: "none" | "agents";
}

/** The whole `viewport.config.{ts,mts,js,mjs}`. Each Viewport package reads only its own key. */
export interface ViewportConfig {
  context?: ContextConfig;
  [pkg: string]: unknown;
}

/**
 * Identity function that types `viewport.config.ts`.
 *
 *     // viewport.config.ts
 *     export default defineConfig({ context: { budget: 8_000, counter: "tiktoken:o200k_base", router: "keyword" } });
 */
export function defineConfig<const T extends ViewportConfig>(config: T): T {
  return config;
}

const CONFIG_KEYS: readonly string[] = [
  "skills",
  "discover",
  "budget",
  "counter",
  "expose",
  "catalog",
  "catalogLimit",
  "onOverBudget",
  "router",
  "always",
  "required",
  "allow",
  "resources",
  "toolName",
  "instructions",
  "clients",
  "counters",
  "routers",
];

const ENUMS: Readonly<Record<string, readonly string[]>> = {
  expose: ["auto", "bound", "deferred", "allowed"],
  catalog: ["system", "tool"],
  onOverBudget: ["reject", "evict"],
  discover: ["none", "agents"],
};

/** @internal Validate a `context` config object. Throws one SpecError listing every problem. */
export function validateConfig(value: unknown, file: string): ContextConfig {
  const issues: SpecIssue[] = [];
  const at = (path: string, code: string, message: string, suggestion?: string) =>
    issues.push({ path, code, message, file, ...(suggestion !== undefined && { suggestion }) });
  if (value === undefined) return {};
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    at("context", "type", "context must be an object.");
    throw new SpecError(issues, { code: "context.config_invalid", subject: file });
  }
  const c = value as Record<string, unknown>;
  for (const key of Object.keys(c)) {
    if (!CONFIG_KEYS.includes(key)) {
      const hint = didYouMean(key, CONFIG_KEYS);
      at(`context.${key}`, "unknown_key", `unknown key.${hint ? ` Did you mean "${hint}"?` : ""}`, hint);
    }
  }
  for (const [key, allowed] of Object.entries(ENUMS)) {
    if (c[key] !== undefined && !allowed.includes(c[key] as string)) {
      at(`context.${key}`, "enum", `must be one of ${allowed.map((a) => `"${a}"`).join(", ")}.`);
    }
  }
  for (const key of ["catalogLimit"]) {
    const v = c[key];
    if (v !== undefined && !(typeof v === "number" && Number.isInteger(v) && v >= 0))
      at(`context.${key}`, "type", "must be a non-negative integer.");
  }
  for (const key of ["always", "required", "allow"]) {
    const v = c[key];
    if (v !== undefined && !(Array.isArray(v) && v.every((x) => typeof x === "string")))
      at(`context.${key}`, "type", "must be a list of skill names.");
  }
  const skills = c.skills;
  if (
    skills !== undefined &&
    typeof skills !== "string" &&
    !(Array.isArray(skills) && skills.every((x) => typeof x === "string"))
  ) {
    at("context.skills", "type", "must be a directory or a list of directories.");
  }
  if (c.budget !== undefined) {
    try {
      toBudget(c.budget as ContextBudget);
    } catch (err) {
      at("context.budget", "type", (err as Error).message);
    }
  }
  if (issues.length > 0) throw new SpecError(issues, { code: "context.config_invalid", subject: file });
  return c as ContextConfig;
}

/** Environment variables: `VIEWPORT_CONTEXT_{SKILLS,BUDGET,COUNTER,EXPOSE}`. */
export function envConfig(env: Readonly<Record<string, string | undefined>> = processEnv()): ContextConfig {
  const out: ContextConfig = {};
  const budget = env.VIEWPORT_CONTEXT_BUDGET;
  if (budget) {
    const n = Number(budget);
    if (!Number.isInteger(n) || n < 0) {
      throw new ContextError(
        "context.config_invalid",
        `VIEWPORT_CONTEXT_BUDGET must be a non-negative integer, got "${budget}".`,
      );
    }
    out.budget = n;
  }
  if (env.VIEWPORT_CONTEXT_COUNTER) out.counter = env.VIEWPORT_CONTEXT_COUNTER;
  const expose = env.VIEWPORT_CONTEXT_EXPOSE;
  if (expose) {
    if (!ENUMS.expose?.includes(expose)) {
      throw new ContextError(
        "context.config_invalid",
        `VIEWPORT_CONTEXT_EXPOSE must be one of auto, bound, deferred, allowed; got "${expose}".`,
      );
    }
    out.expose = expose as Expose;
  }
  // Comma separated: colons appear in Windows paths.
  if (env.VIEWPORT_CONTEXT_SKILLS)
    out.skills = env.VIEWPORT_CONTEXT_SKILLS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  return out;
}

function processEnv(): Record<string, string | undefined> {
  return (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
}

/** File names searched, in order, in the project root. */
export const CONFIG_FILES = ["viewport.config.ts", "viewport.config.mts", "viewport.config.js", "viewport.config.mjs"];

/** What `loadConfig` found. */
export interface LoadedConfig {
  /** Absolute path of the config file, if one was found. */
  readonly file: string | undefined;
  /** The validated `context` key, with `skills` resolved relative to the config file. */
  readonly context: ContextConfig;
}

/**
 * Find and load `viewport.config.{ts,mts,js,mjs}` in `cwd` (default `process.cwd()`), or the given file. TypeScript
 * configs load through `jiti` (an optional peer); JavaScript configs through `import()`. Node only; elsewhere it
 * returns an empty config.
 *
 *     const { context } = await loadConfig();
 */
export async function loadConfig(options: { cwd?: string; file?: string } = {}): Promise<LoadedConfig> {
  const proc = (globalThis as { process?: { cwd?: () => string; versions?: { node?: string } } }).process;
  if (!proc?.versions?.node) return { file: undefined, context: {} };
  const fs = await import("node:fs");
  const path = await import("node:path");
  const url = await import("node:url");
  const cwd = options.cwd ?? (proc.cwd?.() as string);
  let file: string | undefined;
  if (options.file !== undefined) {
    file = path.resolve(cwd, options.file);
    if (!fs.existsSync(file)) throw new ContextError("context.config_missing", `Config file "${file}" does not exist.`);
  } else {
    file = CONFIG_FILES.map((f) => path.join(cwd, f)).find((f) => fs.existsSync(f));
  }
  if (file === undefined) return { file: undefined, context: {} };
  let mod: unknown;
  try {
    if (/\.m?ts$/.test(file)) {
      const { createJiti } = (await import(/* @vite-ignore */ "jiti")) as typeof import("jiti");
      mod = await createJiti(url.pathToFileURL(file).href).import(file, { default: true });
    } else {
      mod = ((await import(/* @vite-ignore */ url.pathToFileURL(file).href)) as { default?: unknown }).default;
    }
  } catch (err) {
    const missingJiti =
      (err as { code?: string }).code === "ERR_MODULE_NOT_FOUND" && String((err as Error).message).includes("jiti");
    throw new ContextError(
      "context.config_unloadable",
      missingJiti
        ? `Loading ${file} needs the optional "jiti" package: pnpm add -D jiti (or use viewport.config.mjs).`
        : `Could not load ${file}: ${(err as Error).message}`,
      { cause: err },
    );
  }
  const root = mod && typeof mod === "object" ? (mod as ViewportConfig) : {};
  const context = validateConfig(root.context, file);
  const dir = path.dirname(file);
  const skills =
    context.skills === undefined
      ? undefined
      : (typeof context.skills === "string" ? [context.skills] : context.skills).map((s) => path.resolve(dir, s));
  return { file, context: { ...context, ...(skills && { skills }) } };
}
