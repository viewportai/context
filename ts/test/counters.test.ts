import { describe, expect, it } from "vitest";
import {
  ContextError,
  counters,
  defineSkill,
  estimate,
  inline,
  loadSkills,
  registerCounter,
  resolveCounter,
  SkillRegistry,
  TOOL_OVERHEAD,
  toolText,
} from "../src/index.js";
import { memoized } from "../src/tokens/counter.js";
import { lazyTiktoken } from "../src/tokens/providers.js";

describe("counters by name", () => {
  it("resolves built-ins and registrations, with a did-you-mean for typos", () => {
    expect(resolveCounter(undefined).name).toBe("estimate");
    const c = estimate();
    expect(resolveCounter(c)).toBe(c);
    registerCounter("halves", (arg) => ({ name: `halves:${arg ?? "1"}`, count: (t) => Math.ceil(t.length / 2) }));
    expect(resolveCounter("halves:3").name).toBe("halves:3");
    expect(resolveCounter("halves").name).toBe("halves:1");
    expect(resolveCounter("mine", { factories: { mine: () => ({ name: "mine", count: () => 1 }) } }).name).toBe("mine");
    expect(() => resolveCounter("estimat")).toThrow(/Did you mean "estimate"/);
    expect(() => resolveCounter("zzzzzz")).toThrow(ContextError);
  });

  it("remote counters need a model and a client", () => {
    expect(() => resolveCounter("anthropic")).toThrow(/needs a model/);
    expect(() => resolveCounter("openai:gpt-5")).toThrow(/needs a openai client/);
    const client = { models: { countTokens: async () => ({ totalTokens: 3 }) } };
    expect(resolveCounter("gemini:gemini-3", { clients: { gemini: client } }).name).toBe("gemini:gemini-3");
  });

  it("counts a tool as its stable JSON plus the overhead", () => {
    const schema = { name: "t", input_schema: { type: "object" } };
    expect(toolText(schema)).toBe('{"description":"","input_schema":{"type":"object"},"name":"t"}');
    expect(counters.estimate().count(toolText(schema)) + TOOL_OVERHEAD).toBeGreaterThan(TOOL_OVERHEAD);
  });
});

describe("tiktoken (gpt-tokenizer)", () => {
  it("counts with the real encoding and treats special tokens as text", async () => {
    const c = await counters.tiktoken();
    expect(c.name).toBe("tiktoken:o200k_base");
    expect(c.count("")).toBe(0);
    expect(c.count("hello world")).toBe(2);
    expect(c.count("<|endoftext|>")).toBeGreaterThan(1);
    await c.warm?.([]); // idempotent
  });
  it("is lazy by name: counting before warm fails clearly, loadSkills warms it", async () => {
    const lazy = resolveCounter("tiktoken:cl100k_base");
    expect(() => lazy.count("x")).toThrow(/not loaded yet/);
    const r = await loadSkills(inline([defineSkill({ name: "a", description: "A.", instructions: "hello world" })]), {
      counter: "tiktoken:cl100k_base",
      config: false,
      env: {},
    });
    expect(r.tokens("a").instructions).toBe(2);
    expect(() => new SkillRegistry([], { counter: "tiktoken" }).options.counter.count("x")).toThrow(ContextError);
  });
  it("fails clearly for an unknown encoding", async () => {
    await expect(lazyTiktoken("no_such_encoding").warm?.([])).rejects.toThrow(/gpt-tokenizer/);
  });
});

describe("remote counters", () => {
  const fakeAnthropic = () => {
    const seen: string[] = [];
    return {
      seen,
      client: {
        messages: {
          countTokens: async (p: { messages: Array<{ content: string }> }) => {
            const text = p.messages[0]?.content ?? "";
            seen.push(text);
            return { input_tokens: 7 + text.split(" ").length };
          },
        },
      },
    };
  };

  it("subtracts the framing, caches warmed texts, and estimates the rest", async () => {
    const { client, seen } = fakeAnthropic();
    const c = counters.anthropic(client, "claude-x");
    expect(c.name).toBe("anthropic:claude-x");
    await c.warm?.(["one two three", "one two three", ""]);
    expect(seen).toEqual(["x", "one two three"]);
    expect(c.count("one two three")).toBe(3);
    expect(c.count("")).toBe(0);
    expect(c.count("not warmed")).toBe(estimate().count("not warmed"));
  });

  it("openai and gemini clients", async () => {
    const o = counters.openai(
      { responses: { inputTokens: { count: async (p: { input: string }) => ({ input_tokens: 1 + p.input.length }) } } },
      "gpt-5",
    );
    await o.warm?.(["abcd"]);
    expect(o.count("abcd")).toBe(4);
    const g = counters.gemini(
      {
        models: {
          countTokens: async (p: { contents: string }) =>
            p.contents === "x" ? { totalTokens: 1 } : p.contents === "none" ? {} : { totalTokens: 2 },
        },
      },
      "g",
    );
    await g.warm?.(["hi", "none"]);
    expect(g.count("hi")).toBe(2);
    expect(g.count("none")).toBe(0);
  });

  it("loadSkills warms a remote counter before counting, so budgets use real counts", async () => {
    const { client, seen } = fakeAnthropic();
    const skill = defineSkill({ name: "a", description: "A.", instructions: "w ".repeat(40).trim(), budget: 41 });
    const r = await loadSkills(inline([skill]), {
      counter: "anthropic:claude-x",
      clients: { anthropic: client },
      config: false,
      env: {},
    });
    expect(r.tokens("a").instructions).toBe(40);
    expect(seen.length).toBeGreaterThan(2);
    expect(r.session().prompt().tokens).toBeGreaterThan(0);
  });

  it("memoized passes warm through and forgets counts taken before it", async () => {
    let real = false;
    const base = {
      name: "b",
      count: (t: string) => (real ? t.length : 0),
      warm: async () => {
        real = true;
      },
    };
    const m = memoized(base);
    expect(memoized(m)).toBe(m);
    expect(m.count("abc")).toBe(0);
    await m.warm?.([]);
    expect(m.count("abc")).toBe(3);
    const small = memoized({ name: "s", count: (t) => t.length }, 2);
    for (const t of ["a", "bb", "ccc", "a"]) small.count(t);
    expect(small.count("ccc")).toBe(3);
  });
});
