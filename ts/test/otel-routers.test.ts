import { describe, expect, it } from "vitest";
import { defineSkill, keywordRouter, type Router, registerRouter, resolveRouter, SkillRegistry } from "../src/index.js";
import { type OtelSpan, otelListener, withOtel } from "../src/otel/index.js";
import { fakeSkills, wordCounter } from "../src/testing/index.js";

const registry = () =>
  fakeSkills(
    {
      refunds: { description: "Refund damaged orders.", body: "Refund.", tools: ["issue_refund"] },
      docs: { description: "Answer how-to questions from the docs.", body: "Cite.", tools: ["search_docs"] },
    },
    { counter: wordCounter(), budget: 1000 },
  );

describe("otel", () => {
  const tracer = () => {
    const spans: Array<{ name: string; attributes: Record<string, unknown>; status?: unknown; ended: boolean }> = [];
    return {
      spans,
      tracer: {
        startSpan(name: string, options?: { attributes?: Record<string, unknown> }) {
          const s = { name, attributes: options?.attributes ?? {}, ended: false } as (typeof spans)[number];
          spans.push(s);
          const span: OtelSpan = {
            setStatus: (st) => {
              s.status = st;
            },
            end: () => {
              s.ended = true;
            },
          };
          return span;
        },
      },
    };
  };

  it("emits assemble, load and unload spans with Viewport attributes", async () => {
    const { tracer: t, spans } = tracer();
    const seen: string[] = [];
    const base = registry().configure({ onEvent: (e) => seen.push(e.type) });
    const s = withOtel(base, { tracer: t }).session();
    s.prompt("hi");
    await s.call("load_skill", { name: "refunds" });
    await s.call("load_skill", { name: "nope" });
    s.unload("refunds");
    expect(spans.map((x) => x.name)).toEqual([
      "viewport.context.assemble",
      "viewport.context.skill.load",
      "viewport.context.skill.load",
      "viewport.context.skill.unload",
    ]);
    expect(spans.every((x) => x.ended)).toBe(true);
    expect(spans[0]?.attributes).toMatchObject({
      "viewport.context.budget.tokens": 1000,
      "viewport.context.over_budget": false,
      "viewport.context.skills": [],
    });
    expect(spans[1]?.attributes).toMatchObject({
      "viewport.context.skill": "refunds",
      "viewport.context.skill.via": "model",
      "viewport.context.load.status": "loaded",
    });
    expect(spans[2]?.status).toEqual({ code: 2, message: "not_found" });
    expect(spans[3]?.attributes).toEqual({
      "viewport.context.skill": "refunds",
      "viewport.context.unload.reason": "manual",
    });
    expect(seen).toEqual(["context_assembly", "skill_load", "skill_load", "skill_unload"]);
  });

  it("is a no-op with the real API and no SDK registered", () => {
    const s = withOtel(registry()).session();
    expect(() => s.prompt("hi")).not.toThrow();
    const listener = otelListener();
    listener({ type: "skill_unload", skill: "x" }, {});
    listener({ type: "context_assembly", tokens: 1 }, {});
  });
});

describe("routers", () => {
  it("resolves by name with an optional topK and validates it", () => {
    expect(resolveRouter(undefined)).toBeUndefined();
    const r = keywordRouter();
    expect(resolveRouter(r)).toBe(r);
    expect(resolveRouter("keyword")?.name).toBe("keyword");
    expect(() => resolveRouter("keyword:0")).toThrow(/positive integer/);
    expect(() => resolveRouter("keywrd")).toThrow(/Did you mean "keyword"/);
    registerRouter("first", () => ({ name: "first", route: (_i, c) => c.slice(0, 1).map((s) => s.name) }));
    expect(resolveRouter("first")?.name).toBe("first");
    expect(resolveRouter("mine", { mine: () => r })).toBe(r);
  });

  it("routes once per input, only among loadable router/model skills", () => {
    const reg = new SkillRegistry(
      [
        defineSkill({ name: "refunds", description: "Refund damaged orders for money back." }),
        defineSkill({ name: "secret", description: "Refund secrets.", loading: "manual" }),
        defineSkill({ name: "docs", description: "Answer how-to questions from the help center." }),
        defineSkill({ name: "shipping", description: "Track parcels and carriers." }),
        defineSkill({ name: "billing", description: "Explain invoices and payment methods." }),
      ],
      { router: "keyword:2" },
    );
    const s = reg.session();
    s.prompt("refund my damaged order");
    expect(s.loadedNames).toEqual(["refunds"]);
    expect(s.loaded[0]?.via).toBe("router");
  });

  it("async routers need prepare()", async () => {
    const slow: Router = { name: "slow", route: async (_input, candidates) => [candidates[0]?.name ?? "", "ghost"] };
    const reg = registry().configure({ router: slow });
    expect(() => reg.session().prompt("hi")).toThrow(/await session.prepare/);
    const s = reg.session();
    await s.prepare("hi");
    await s.prepare("hi");
    expect(s.loadedNames).toEqual(["docs"]);
    expect(s.prompt("hi").sections.some((x) => x.id === "skill:docs")).toBe(true);
  });

  it("BM25 ranks by term overlap with ties broken by name", () => {
    const r = keywordRouter({ topK: 5, minScore: 0 });
    const skills = registry();
    expect(r.route("", [...skills])).toEqual([]);
    expect(r.route("questions about docs", [...skills])).toEqual(["docs"]);
  });
});
