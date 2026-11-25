import { didYouMean, stableJson } from "../core.js";
import { ContextError } from "../errors.js";
import { estimateTokens, WEIGHTS } from "./estimate.js";
import { PROVIDER_FACTORIES } from "./providers.js";

/** The parts of a tool a model sees, as counted for the budget. */
export interface ToolSchema {
  readonly name: string;
  readonly description?: string;
  readonly input_schema: Record<string, unknown>;
}

/**
 * Counts tokens. Synchronous on purpose: `session.prompt()` is pure and does no IO. Counters that need IO (provider
 * endpoints, a tokenizer module) implement `warm()`, which `loadSkills` awaits once with every stable text.
 *
 *     const words: TokenCounter = { name: "words", count: (t) => t.split(/\s+/).filter(Boolean).length };
 */
export interface TokenCounter {
  /** Shown in `prompt.explain()` and lint messages, e.g. `estimate` or `tiktoken:o200k_base`. */
  readonly name: string;
  count(text: string): number;
  /** Count one tool definition. Default: `count(toolText(tool)) + TOOL_OVERHEAD`. */
  countTool?(tool: ToolSchema): number;
  /** Precompute counts (remote counters) or load a tokenizer. Called by `loadSkills` before any count. */
  warm?(texts: readonly string[]): Promise<void>;
}

/** Fixed framing tokens per tool definition, added by the default tool counting. */
export const TOOL_OVERHEAD = WEIGHTS.TOOL_OVERHEAD;

/** The text a tool definition is counted as: `stableJson({ description, input_schema, name })`. */
export function toolText(tool: ToolSchema): string {
  return stableJson({ description: tool.description ?? "", input_schema: tool.input_schema, name: tool.name });
}

/** Count a tool definition with `counter.countTool`, or its stable JSON plus `TOOL_OVERHEAD`. */
export function countTool(counter: TokenCounter, tool: ToolSchema): number {
  if (counter.countTool) return counter.countTool(tool);
  return counter.count(toolText(tool)) + TOOL_OVERHEAD;
}

const ESTIMATE: TokenCounter = Object.freeze({ name: "estimate", count: estimateTokens });

/**
 * The default counter: deterministic, dependency free, pinned by `spec/conformance/estimate`.
 *
 *     loadSkills("skills", { counter: counters.estimate() });
 */
export function estimate(): TokenCounter {
  return ESTIMATE;
}

const MEMO = Symbol.for("viewportai.context.memoized");

/**
 * @internal Memoize a counter by text (counts are pure functions of the text). `warm()` passes through and clears
 * the memo, so counts taken before warming (estimates) never stick.
 */
export function memoized(counter: TokenCounter, max = 20_000): TokenCounter {
  if ((counter as { [MEMO]?: true })[MEMO]) return counter;
  const cache = new Map<string, number>();
  const count = (text: string): number => {
    const hit = cache.get(text);
    if (hit !== undefined) return hit;
    const n = counter.count(text);
    if (cache.size >= max) cache.delete(cache.keys().next().value as string);
    cache.set(text, n);
    return n;
  };
  const out: TokenCounter = {
    name: counter.name,
    count,
    ...(counter.countTool && { countTool: counter.countTool.bind(counter) }),
    ...(counter.warm && {
      warm: async (texts: readonly string[]) => {
        await counter.warm?.(texts);
        cache.clear();
      },
    }),
  };
  Object.defineProperty(out, MEMO, { value: true });
  return out;
}

/** Clients the remote counters accept (anything with the official SDK's method). */
export interface CounterClients {
  readonly anthropic?: AnthropicCountingClient;
  readonly openai?: OpenAICountingClient;
  readonly gemini?: GeminiCountingClient;
}

/** Anything with Anthropic's `messages.countTokens` (the official SDK client). */
export interface AnthropicCountingClient {
  messages: {
    countTokens(params: {
      model: string;
      messages: Array<{ role: "user"; content: string }>;
    }): PromiseLike<{ input_tokens: number }>;
  };
}

/** Anything with OpenAI's `responses.inputTokens.count` (the official SDK client). */
export interface OpenAICountingClient {
  responses: {
    inputTokens: { count(params: { model: string; input: string }): PromiseLike<{ input_tokens: number }> };
  };
}

/** Anything with google-genai's `models.countTokens`. */
export interface GeminiCountingClient {
  models: { countTokens(params: { model: string; contents: string }): PromiseLike<{ totalTokens?: number }> };
}

/** Builds a counter from the text after the colon in `"name:arg"`. */
export type CounterFactory = (arg: string | undefined, clients: CounterClients) => TokenCounter;

const FACTORIES = new Map<string, CounterFactory>([
  ["estimate", () => ESTIMATE],
  ...Object.entries(PROVIDER_FACTORIES),
]);

/**
 * Register a counter by name so config can refer to it (`counter: "mine"` or `"mine:arg"`). Built in: `estimate`,
 * `tiktoken:<encoding>`, `anthropic:<model>`, `openai:<model>`, `gemini:<model>`. Prefer scoped registrations
 * through `defineConfig({ context: { counters } })` or `loadSkills(..., { counters })`.
 *
 *     registerCounter("chars", () => ({ name: "chars", count: (t) => Math.ceil(t.length / 4) }));
 */
export function registerCounter(name: string, factory: CounterFactory): void {
  FACTORIES.set(name, factory);
}

/**
 * Resolve `"name"` or `"name:arg"` (or pass a counter through). Scoped `factories` win over global registrations.
 * Throws `context.counter_unknown` for unknown names.
 */
export function resolveCounter(
  spec: string | TokenCounter | undefined,
  options: { factories?: Readonly<Record<string, CounterFactory>>; clients?: CounterClients } = {},
): TokenCounter {
  if (spec === undefined) return ESTIMATE;
  if (typeof spec !== "string") return spec;
  const i = spec.indexOf(":");
  const name = i < 0 ? spec : spec.slice(0, i);
  const factory = options.factories?.[name] ?? FACTORIES.get(name);
  if (!factory) {
    const known = [...new Set([...FACTORIES.keys(), ...Object.keys(options.factories ?? {})])].sort();
    const hint = didYouMean(name, known);
    throw new ContextError(
      "context.counter_unknown",
      `Unknown token counter "${name}".${hint ? ` Did you mean "${hint}"?` : ""} Known: ${known.join(", ")}.`,
    );
  }
  return factory(i < 0 ? undefined : spec.slice(i + 1), options.clients ?? {});
}
