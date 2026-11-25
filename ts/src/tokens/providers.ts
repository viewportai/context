import { ContextError } from "../errors.js";
import type {
  AnthropicCountingClient,
  CounterClients,
  GeminiCountingClient,
  OpenAICountingClient,
  TokenCounter,
} from "./counter.js";
import { estimateTokens } from "./estimate.js";

interface Tokenizer {
  countTokens(text: string, options?: { disallowedSpecial?: Set<string> }): number;
}

/**
 * @internal A local OpenAI tokenizer (optional `gpt-tokenizer` package), loaded by `warm()`. Counting before the
 * module is loaded throws `context.counter_not_ready`.
 */
export function lazyTiktoken(encoding = "o200k_base"): TokenCounter {
  let mod: Tokenizer | undefined;
  const name = `tiktoken:${encoding}`;
  return {
    name,
    count(text) {
      if (!text) return 0;
      if (!mod) {
        throw new ContextError(
          "context.counter_not_ready",
          `The ${name} counter is not loaded yet. Create it with \`await counters.tiktoken("${encoding}")\`, or load skills with loadSkills(), which warms it.`,
        );
      }
      // Special-token strings in user text are counted as text, never rejected.
      return mod.countTokens(text, { disallowedSpecial: new Set() });
    },
    async warm() {
      if (mod) return;
      try {
        mod = (await import(/* @vite-ignore */ `gpt-tokenizer/encoding/${encoding}`)) as Tokenizer;
      } catch (err) {
        throw new ContextError(
          "context.counter_unavailable",
          `The ${name} counter needs the optional "gpt-tokenizer" package with encoding "${encoding}": pnpm add gpt-tokenizer`,
          { cause: err },
        );
      }
    },
  };
}

/**
 * A local OpenAI tokenizer through the optional `gpt-tokenizer` package. Encodings: `o200k_base` (gpt-4o, gpt-4.1,
 * gpt-5, o-series), `cl100k_base`, `o200k_harmony`. Async to create (loads the encoding), synchronous to use.
 *
 *     const skills = await loadSkills("skills", { counter: await counters.tiktoken("o200k_base") });
 */
export async function tiktoken(encoding = "o200k_base"): Promise<TokenCounter> {
  const counter = lazyTiktoken(encoding);
  await counter.warm?.([]);
  return counter;
}

/**
 * A counter backed by an async endpoint. `prompt()` is synchronous, so `warm()` (awaited by `loadSkills`) counts
 * every stable text up front, eight requests at a time; texts it has not seen (per-turn extras) fall back to the
 * estimator. The fixed per-request framing is measured once (`countOne("x") - 1`) and subtracted.
 *
 *     const mine = counters.remote("mine", async (text) => (await api.count(text)).tokens);
 */
export function remote(name: string, countOne: (text: string) => PromiseLike<number>): TokenCounter {
  const cache = new Map<string, number>();
  let framing: number | undefined;
  return {
    name,
    count(text) {
      if (!text) return 0;
      return cache.get(text) ?? estimateTokens(text);
    },
    async warm(texts) {
      if (framing === undefined) framing = Math.max(0, (await countOne("x")) - 1);
      const f = framing;
      const todo = [...new Set(texts)].filter((t) => t && !cache.has(t));
      for (let i = 0; i < todo.length; i += 8) {
        await Promise.all(todo.slice(i, i + 8).map(async (t) => cache.set(t, Math.max(0, (await countOne(t)) - f))));
      }
    },
  };
}

/**
 * Anthropic `messages.countTokens` (free endpoint, separate rate limit).
 *
 *     counters.anthropic(new Anthropic(), "claude-sonnet-4-5")
 */
export function anthropic(client: AnthropicCountingClient, model: string): TokenCounter {
  return remote(
    `anthropic:${model}`,
    async (text) =>
      (await client.messages.countTokens({ model, messages: [{ role: "user", content: text }] })).input_tokens,
  );
}

/**
 * OpenAI `responses.inputTokens.count`.
 *
 *     counters.openai(new OpenAI(), "gpt-5")
 */
export function openai(client: OpenAICountingClient, model: string): TokenCounter {
  return remote(
    `openai:${model}`,
    async (text) => (await client.responses.inputTokens.count({ model, input: text })).input_tokens,
  );
}

/**
 * Gemini `models.countTokens`.
 *
 *     counters.gemini(new GoogleGenAI({}), "gemini-3-pro")
 */
export function gemini(client: GeminiCountingClient, model: string): TokenCounter {
  return remote(
    `gemini:${model}`,
    async (text) => (await client.models.countTokens({ model, contents: text })).totalTokens ?? 0,
  );
}

/** @internal Factories for the built-in names, used by `resolveCounter`. */
export const PROVIDER_FACTORIES = {
  tiktoken: (arg: string | undefined) => lazyTiktoken(arg ?? "o200k_base"),
  anthropic: (arg: string | undefined, clients: CounterClients) =>
    anthropic(need(clients.anthropic, "anthropic", model("anthropic", arg)), arg as string),
  openai: (arg: string | undefined, clients: CounterClients) =>
    openai(need(clients.openai, "openai", model("openai", arg)), arg as string),
  gemini: (arg: string | undefined, clients: CounterClients) =>
    gemini(need(clients.gemini, "gemini", model("gemini", arg)), arg as string),
} as const;

function model(provider: string, arg: string | undefined): string {
  if (!arg) {
    throw new ContextError("context.counter_invalid", `The ${provider} counter needs a model: "${provider}:<model>".`);
  }
  return arg;
}

function need<T>(client: T | undefined, provider: string, modelName: string): T {
  if (client === undefined) {
    throw new ContextError(
      "context.counter_unavailable",
      `The counter "${provider}:${modelName}" needs a ${provider} client: pass clients: { ${provider}: client } to loadSkills or defineConfig.`,
    );
  }
  return client;
}
