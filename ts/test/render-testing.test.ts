import { describe, expect, it } from "vitest";
import {
  anthropicToolResult,
  ContextBudgetExceeded,
  defineSkill,
  firstSentence,
  normalizeText,
  type Prompt,
  registerRenderer,
  renderGemini,
  renderGeneric,
  SkillRegistry,
  truncateText,
} from "../src/index.js";
import {
  call,
  contextMatchers,
  fakeSkills,
  fixedCounter,
  load,
  promptSerializer,
  say,
  script,
  wordCounter,
} from "../src/testing/index.js";

expect.extend(contextMatchers);

const skills = () =>
  fakeSkills(
    {
      refunds: {
        description: "Refund damaged orders. Use for money back.",
        body: "Refund up to $100.",
        tools: ["issue_refund"],
        priority: 80,
      },
      docs: { description: "Answer from the docs.", body: "Cite.", tools: ["search_docs"] },
      admin: { description: "Admin.", body: "Careful.", tools: ["reset"], loading: "manual" },
    },
    { counter: wordCounter(), instructions: "You are support." },
  );

describe("renderers", () => {
  it("anthropic tool results carry tool_reference blocks for newly bound tools", async () => {
    const s = skills().session();
    const r = await s.call("load_skill", { name: "refunds" });
    expect(anthropicToolResult(r, "tu_1").content).toEqual([
      { type: "text", text: r.content },
      { type: "tool_reference", tool_name: "issue_refund" },
    ]);
    expect(anthropicToolResult(r, "tu_1", { expose: "bound" }).content).toHaveLength(1);
    const bad = await s.call("load_skill", { name: "nope" });
    expect(anthropicToolResult(bad, "tu_2")).toMatchObject({ is_error: true });
  });

  it("anthropic declares no deferred tools when nothing could surface them", () => {
    const r = new SkillRegistry([defineSkill({ name: "a", description: "A.", tools: ["t"], loading: "manual" })], {
      tools: [{ name: "t", description: "T.", input_schema: { type: "object" }, execute: async () => 1 }],
    });
    expect(r.session().prompt().render<{ tools: unknown[] }>("anthropic").tools).toEqual([]);
  });

  it("appends the input after the messages in every provider's shape", () => {
    const p = skills()
      .session()
      .prompt("hi", { messages: [{ role: "user", content: "earlier" }] });
    expect(renderGeneric(p).messages).toEqual([
      { role: "user", content: "earlier" },
      { role: "user", content: "hi" },
    ]);
    expect(renderGemini(p).contents).toEqual([
      { role: "user", content: "earlier" },
      { role: "user", parts: [{ text: "hi" }] },
    ]);
    expect(p.render<{ input: unknown[] }>("openai").input).toHaveLength(2);
    expect(p.render<{ messages: unknown[] }>("openai", { api: "chat" }).messages).toHaveLength(3);
    expect(p.render<{ messages: unknown[] }>("anthropic").messages).toHaveLength(2);
    const bare = skills().session().prompt();
    expect(renderGeneric(bare).messages).toBeUndefined();
    expect(renderGemini(bare).contents).toBeUndefined();
  });

  it("passes provider options through and supports custom renderers", () => {
    const r = new SkillRegistry([defineSkill({ name: "a", description: "A.", tools: ["t"] })], {
      tools: [
        {
          name: "t",
          description: "T.",
          input_schema: { type: "object" },
          provider_options: { anthropic: { strict: true }, openai: { strict: true }, gemini: { behavior: "BLOCKING" } },
          execute: async () => 1,
        } as never,
      ],
    });
    const s = r.session();
    s.load("a");
    const p = s.prompt();
    expect(p.render<{ tools: Array<Record<string, unknown>> }>("anthropic").tools[1]).toMatchObject({
      name: "t",
      strict: true,
    });
    expect(p.render<{ tools: Array<Record<string, unknown>> }>("openai").tools[1]).toMatchObject({
      name: "t",
      strict: true,
    });
    expect(JSON.stringify(p.render("gemini"))).toContain('"behavior":"BLOCKING"');
    registerRenderer("names", (prompt) => prompt.toolNames);
    expect(p.render("names")).toEqual(["load_skill", "t"]);
    expect(() => p.render("nope")).toThrow(/No renderer "nope"/);
  });
});

describe("prompt", () => {
  it("rejects duplicate extra ids, normalizes extra text, and explains itself", () => {
    const s = skills().session();
    expect(() => s.prompt(undefined, { extra: [{ id: "catalog", text: "x" }] })).toThrow(/collides/);
    const p = s.prompt(undefined, { extra: { note: "a  \r\nb\n\n" } });
    expect(p.system.endsWith("a\nb")).toBe(true);
    expect(String(p)).toContain("prompt (words)");
    expect(String(p.budget)).toMatch(/tokens \(no budget\)/);
    expect(p.toJSON()).toMatchObject({ budget: { input_tokens: null, remaining: null } });
  });

  it("throws for section caps as well as the total", () => {
    const capped = skills()
      .configure({ budget: { sections: { catalog: 1 } } })
      .session()
      .prompt();
    expect(() => capped.throwIfOverBudget()).toThrow(/catalog section is over its cap/);
    const both = skills()
      .configure({ budget: { input_tokens: 1, sections: { catalog: 1 } } })
      .session()
      .prompt();
    expect(() => both.throwIfOverBudget()).toThrow(ContextBudgetExceeded);
    const fine = skills().session().prompt();
    expect(fine.throwIfOverBudget()).toBe(fine);
  });

  it("drops extras whose cap is too small to truncate to", () => {
    const p = skills()
      .configure({ budget: { sections: { kb: 3 } } })
      .session()
      .prompt(undefined, { extra: { kb: "one two three four" } });
    expect(p.dropped).toEqual([{ id: "kb", action: "dropped", tokens_saved: 4 }]);
  });

  it("serializes for snapshots", () => {
    const p = skills().session().prompt();
    expect(promptSerializer.test(p)).toBe(true);
    expect(promptSerializer.test({})).toBe(false);
    expect(promptSerializer.serialize(p)).toContain("--- system\nYou are support.");
  });
});

describe("testing helpers", () => {
  it("scripted runs, matchers and their failure messages", async () => {
    const run = await script(load("refunds"), call("issue_refund", { order_id: "A-1" }), say("Done")).run(
      skills().session(),
    );
    expect(run.output).toBe("Done");
    expect(run.results).toHaveLength(2);
    expect(run.messages[0]).toEqual({ role: "user", content: "Scripted input." });
    expect(run).toHaveLoaded("refunds", { tools: ["issue_refund"], via: "model", tokens: 7 });
    expect(run.session).not.toHaveLoaded("docs");
    expect(run.session.prompt()).toBeWithinBudget();
    expect(run).toInvalidateCacheAtMost(0);
    expect(run.cacheInvalidationsFor("gemini")).toBe(1);

    const m = contextMatchers;
    expect(m.toHaveLoaded({}, "x").message()).toBe("expected a Session or Run");
    expect(m.toHaveLoaded(run, "docs").message()).toMatch(/loaded: \[refunds\]/);
    expect(m.toHaveLoaded(run, "refunds", { tools: ["x"], tokens: 1, via: "router" }).message()).toBe(
      '"refunds" is loaded but has tools [issue_refund] and via model and tokens 7 (its <skill_content> block, words)',
    );
    expect(m.toSharePrefixWith({}, run.prompts[0] as Prompt).pass).toBe(false);
    const other = skills().configure({ instructions: "Different." }).session().prompt();
    expect(m.toSharePrefixWith(run.prompts[0], other).message()).toMatch(/to share a cacheable prefix/);
    expect(m.toSharePrefixWith(run.prompts[0], run.prompts[0] as Prompt).message()).toMatch(/not to share/);
    expect(m.toBeWithinBudget(1).pass).toBe(false);
    const over = skills().configure({ budget: 1 }).session().prompt();
    expect(m.toBeWithinBudget(over).message()).toMatch(/over budget/);
    expect(m.toBeWithinBudget(run.prompts[0]).message()).toMatch(/expected to be over budget/);
    expect(m.toInvalidateCacheAtMost({}, 1).pass).toBe(false);
    expect(m.toInvalidateCacheAtMost(run, -1, "openai").message()).toMatch(/\(openai\)/);
  });

  it("scripts expose their tool calls and final text", () => {
    const sc = script(load("a"), call("t", { x: 1 }), say("bye"));
    expect(sc.toolCalls()).toEqual([
      { name: "load_skill", args: { name: "a" } },
      { name: "t", args: { x: 1 } },
    ]);
    expect(sc.toolCalls("activate_skill")[0]?.name).toBe("activate_skill");
    expect(sc.finalText).toBe("bye");
    expect(script(load("a")).finalText).toBeUndefined();
  });

  it("deterministic counters", () => {
    const f = fixedCounter(7);
    expect([f.count(""), f.count("x"), f.countTool?.({ name: "t", input_schema: {} })]).toEqual([0, 7, 7]);
    const w = wordCounter();
    expect(w.count(" a\tb c\n")).toBe(2);
  });
});

describe("text rules", () => {
  it("first sentence, normalization and truncation", () => {
    expect(firstSentence("A. B")).toBe("A.");
    expect(normalizeText("\n a \r\n")).toBe(" a");
    const c = (t: string) => t.length;
    expect(truncateText("x".repeat(100), 12, c)).toBe("[truncated 100 tokens]");
    expect(truncateText("x".repeat(100), 20, c)).toBe(`${"x".repeat(8)}\n\n[truncated 92 tokens]`);
    expect(truncateText("short", 20, c)).toBe("short");
  });
});
