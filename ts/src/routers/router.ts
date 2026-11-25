import { didYouMean } from "../core.js";
import { ContextError } from "../errors.js";
import type { Skill } from "../skill.js";
import { keywordRouter } from "./keyword.js";

/**
 * Picks skills for an input before the first model call. A sync router runs inside `prompt()`; an async one needs
 * `await session.prepare(input)` first.
 *
 *     const byPrefix: Router = { name: "prefix", route: (input, skills) => skills.filter((s) => input.startsWith(s.name)).map((s) => s.name) };
 */
export interface Router {
  readonly name: string;
  route(input: string, candidates: readonly Skill[]): readonly string[] | Promise<readonly string[]>;
}

/** Builds a router from the text after the colon in `"name:arg"`. */
export type RouterFactory = (arg: string | undefined) => Router;

const FACTORIES = new Map<string, RouterFactory>([
  ["keyword", (arg) => keywordRouter(arg === undefined ? {} : { topK: positiveInt(arg, "keyword") })],
]);

function positiveInt(arg: string, name: string): number {
  const n = Number(arg);
  if (!Number.isInteger(n) || n < 1) {
    throw new ContextError(
      "context.router_invalid",
      `Router "${name}:${arg}": the argument must be a positive integer.`,
    );
  }
  return n;
}

/**
 * Register a router by name so config can refer to it (`router: "mine"`). Built in: `keyword` (`keyword:<topK>`).
 *
 *     registerRouter("prefix", () => byPrefix);
 */
export function registerRouter(name: string, factory: RouterFactory): void {
  FACTORIES.set(name, factory);
}

/** Resolve `"name"` or `"name:arg"` (or pass a router through). Scoped `factories` win over global registrations. */
export function resolveRouter(
  spec: string | Router | undefined,
  factories: Readonly<Record<string, RouterFactory>> = {},
): Router | undefined {
  if (spec === undefined || typeof spec !== "string") return spec;
  const i = spec.indexOf(":");
  const name = i < 0 ? spec : spec.slice(0, i);
  const factory = factories[name] ?? FACTORIES.get(name);
  if (!factory) {
    const known = [...new Set([...FACTORIES.keys(), ...Object.keys(factories)])].sort();
    const hint = didYouMean(name, known);
    throw new ContextError(
      "context.router_unknown",
      `Unknown router "${name}".${hint ? ` Did you mean "${hint}"?` : ""} Known: ${known.join(", ")}.`,
    );
  }
  return factory(i < 0 ? undefined : spec.slice(i + 1));
}
