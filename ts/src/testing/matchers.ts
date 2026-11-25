import { Prompt } from "../prompt.js";
import { Session } from "../session.js";
import { Run } from "./script.js";

interface MatcherResult {
  pass: boolean;
  message: () => string;
}

/** What `toHaveLoaded` can check besides the name. */
export interface LoadedExpectation {
  /** The skill's content tokens as placed (`LoadedSkill.tokens`). */
  tokens?: number;
  /** The tools the skill binds, in order. */
  tools?: string[];
  via?: string;
}

/**
 * vitest matchers: `toHaveLoaded`, `toSharePrefixWith`, `toBeWithinBudget`, `toInvalidateCacheAtMost`.
 *
 *     expect.extend(contextMatchers);
 *     expect(session).toHaveLoaded("refunds", { tools: ["issue_refund"] });
 */
export const contextMatchers = {
  toHaveLoaded(received: unknown, skill: string, expected: LoadedExpectation = {}): MatcherResult {
    const session = received instanceof Run ? received.session : received;
    if (!(session instanceof Session)) return { pass: false, message: () => "expected a Session or Run" };
    const entry = session.loaded.find((e) => e.name === skill);
    if (!entry) {
      return {
        pass: false,
        message: () => `expected "${skill}" to be loaded; loaded: [${session.loadedNames.join(", ")}]`,
      };
    }
    const problems: string[] = [];
    if (expected.tools) {
      const tools = entry.skill.tools;
      if (JSON.stringify(tools) !== JSON.stringify(expected.tools)) problems.push(`tools [${tools.join(", ")}]`);
    }
    if (expected.via !== undefined && entry.via !== expected.via) problems.push(`via ${entry.via}`);
    if (expected.tokens !== undefined && entry.tokens !== expected.tokens) {
      problems.push(
        `tokens ${entry.tokens} (its ${entry.tier === "transcript" ? "<skill_content> block" : "<skill> section"}, ${session.options.counter.name})`,
      );
    }
    return {
      pass: problems.length === 0,
      message: () =>
        problems.length
          ? `"${skill}" is loaded but has ${problems.join(" and ")}`
          : `expected "${skill}" not to be loaded`,
    };
  },
  toSharePrefixWith(received: unknown, other: Prompt): MatcherResult {
    if (!(received instanceof Prompt)) return { pass: false, message: () => "expected a Prompt" };
    const pass = received.sharesPrefixWith(other);
    return {
      pass,
      message: () =>
        pass
          ? "expected prompts not to share a cacheable prefix"
          : `expected prompts to share a cacheable prefix\n  static: ${received.prefix.static} vs ${other.prefix.static}\n${received.explain()}\n---\n${other.explain()}`,
    };
  },
  toBeWithinBudget(received: unknown): MatcherResult {
    if (!(received instanceof Prompt)) return { pass: false, message: () => "expected a Prompt" };
    return {
      pass: received.budget.ok,
      message: () =>
        received.budget.ok
          ? `expected to be over budget: ${String(received.budget)}`
          : `over budget\n${received.explain()}`,
    };
  },
  toInvalidateCacheAtMost(
    received: unknown,
    n: number,
    provider?: "anthropic" | "openai" | "gemini" | "generic",
  ): MatcherResult {
    if (!(received instanceof Run)) return { pass: false, message: () => "expected a Run" };
    const got = provider ? received.cacheInvalidationsFor(provider) : received.cacheInvalidations;
    return {
      pass: got <= n,
      message: () => `expected at most ${n} cache invalidations${provider ? ` (${provider})` : ""}, got ${got}`,
    };
  },
};

/**
 * Snapshot serializer: prompts snapshot as their `explain()` table followed by the system text.
 *
 *     expect.addSnapshotSerializer(promptSerializer);
 *     expect(session.prompt()).toMatchSnapshot();
 */
export const promptSerializer = {
  test: (v: unknown): boolean => v instanceof Prompt,
  serialize: (v: Prompt): string => `${v.explain()}\n--- system\n${v.system}`,
};

declare module "vitest" {
  interface Matchers<R extends void | Promise<void> = void | Promise<void>, T = unknown> {
    /** The session (or run's session) has loaded `skill`, optionally with exact tokens and tools. */
    toHaveLoaded(skill: string, expected?: LoadedExpectation): R;
    /** Both prompts share a cacheable prefix. */
    toSharePrefixWith(other: Prompt): R;
    /** The prompt is within its budget (`prompt.budget.ok`). */
    toBeWithinBudget(): R;
    /** A scripted run broke the cached prefix at most `n` times (generic digests, or as `provider` renders it). */
    toInvalidateCacheAtMost(n: number, provider?: "anthropic" | "openai" | "gemini" | "generic"): R;
    /** @internal keeps T used */
    readonly __contextMatchersT?: T;
  }
}
