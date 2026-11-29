import { SpecError, trace, wrapTool } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import {
  ContextError,
  defineSkill,
  inline,
  loadSkills,
  type SessionState,
  SkillNotFound,
  SkillRegistry,
  type Tool,
} from "../src/index.js";
import { fakeSkills, fakeTool, wordCounter } from "../src/testing/index.js";
import { TOOLS } from "./helpers.js";

const registry = (opts: ConstructorParameters<typeof SkillRegistry>[1] = {}) =>
  new SkillRegistry(
    [
      defineSkill({
        name: "orders",
        description: "Look up orders.",
        instructions: "Look up first.",
        tools: ["lookup_order"],
      }),
      defineSkill({
        name: "refunds",
        description: "Refunds.",
        instructions: "Refund carefully.",
        tools: ["issue_refund"],
        requires: ["orders"],
      }),
      defineSkill({ name: "docs", description: "Docs.", instructions: "Cite.", tools: ["search_docs", "draft_reply"] }),
      defineSkill({ name: "voice", description: "Tone.", instructions: "Be kind.", loading: "always" }),
    ],
    { tools: TOOLS, counter: wordCounter(), ...opts },
  );

describe("guard and recording", () => {
  it("records every call as one core tool_call, refused calls with an error", async () => {
    const s = registry().session();
    const { trajectory } = await trace(async () => {
      await s.call("search_docs", { query: "x" }, { callId: "c1" });
      await s.call("load_skill", { name: "docs" }, { callId: "c2" });
      s.nextStep();
      await s.call("search_docs", { query: "x" }, { callId: "c3" });
    });
    const calls = trajectory.events.filter((e) => e.type === "tool_call") as unknown as Array<Record<string, unknown>>;
    expect(
      calls.map((c) => [c.tool_name, c.call_id, (c.error as { type?: string } | undefined)?.type ?? null]),
    ).toEqual([
      ["search_docs", "c1", "context.tool_not_loaded"],
      ["load_skill", "c2", null],
      ["search_docs", "c3", null],
    ]);
    const load = trajectory.events.find((e) => e.type === "skill_load") as unknown as Record<string, unknown>;
    expect(load.parent_id).toBe(calls[1]?.id);
  });

  it("composes with other middlewares and passes foreign tools through", async () => {
    const s = registry().session();
    const foreign = fakeTool("not_in_registry");
    expect(s.guard(foreign)).toBe(foreign);
    const order: string[] = [];
    const audit = (t: Tool) => ({
      ...t,
      execute: async (a: never, c: never) => {
        order.push(`audit:${t.name}`);
        return t.execute(a, c);
      },
    });
    const tool = wrapTool(TOOLS[2] as Tool, s.guard, audit);
    await expect(tool.execute({ query: "q" })).rejects.toThrow(/Load the docs skill first/);
    expect(order).toEqual([]);
    s.load("docs");
    await tool.execute({ query: "q" });
    expect(order).toEqual(["audit:search_docs"]);
    const g = s.guard(TOOLS[0] as never);
    expect(s.guard(g)).toBe(g);
  });

  it("returns tool errors as values with core ErrorInfo", async () => {
    const boom = { ...fakeTool("boom"), execute: async () => Promise.reject(new TypeError("bad input")) };
    const r = fakeSkills(
      { x: { description: "X.", tools: ["boom", "weird"] } },
      { tools: [boom, { ...fakeTool("weird"), execute: async () => 1n } as never] },
    ).session();
    r.load("x");
    expect(await r.call("boom")).toMatchObject({
      ok: false,
      refused: false,
      content: "Error: bad input",
      error: { type: "TypeError", message: "bad input" },
    });
    expect((await r.call("weird")).content).toBe("1");
    const ok = await r.call("boom", {}, { signal: new AbortController().signal, sink: () => {} });
    expect(ok.ok).toBe(false);
  });
});

describe("loading rules", () => {
  it("unloads dependencies with their requester and refuses unsafe unloads", () => {
    const s = registry().session();
    s.load("refunds");
    expect(() => s.unload("orders")).toThrow(/refunds requires it/);
    expect(() => s.unload("voice")).toThrow(ContextError);
    expect(() => s.unload("nope")).toThrow(SkillNotFound);
    expect(s.unload("refunds")).toBe(true);
    expect(s.loadedNames).toEqual(["voice"]);
    expect(s.unload("refunds")).toBe(false);
  });

  it("parallel calls in one step apply in call order, and a tool waits for the step after its load", async () => {
    const s = registry().session();
    const [a, b] = await Promise.all([
      s.call("load_skill", { name: "orders" }),
      s.call("lookup_order", { order_id: "A-1" }),
    ]);
    expect(a.ok).toBe(true);
    expect(b.refused).toBe(true);
    expect(b.content).toMatch(/^lookup_order is not available yet: the orders skill was loaded in this same step\./);
    s.prompt(); // the next model step
    expect((await s.call("lookup_order", { order_id: "A-1" })).ok).toBe(true);
    // A code load is the host's decision and applies at once.
    const c = registry().session();
    c.load("orders");
    expect((await c.call("lookup_order", { order_id: "A-1" })).ok).toBe(true);
  });

  it("validates session options", () => {
    expect(() => registry().session({ always: ["nope"] })).toThrow(SpecError);
    expect(() => registry().configure({ catalogLimit: -1 })).toThrow(/catalogLimit/);
    expect(() => registry().configure({ budget: -1 })).toThrow(/non-negative integer/);
    expect(() => registry().configure({ budget: { sections: { x: 1.5 } } })).toThrow(/sections.x/);
    expect(registry().session({ budget: undefined }).options.budget).toBeUndefined();
  });

  it("loads always skills' dependencies first, in the static tier", () => {
    const r = new SkillRegistry([
      defineSkill({ name: "a", description: "A.", requires: ["b"], loading: "always", priority: 10 }),
      defineSkill({ name: "b", description: "B." }),
      defineSkill({ name: "c", description: "C.", loading: "always" }),
    ]);
    const s = r.session();
    expect(s.loaded.map((l) => [l.name, l.via, l.tier])).toEqual([
      ["c", "always", "static"],
      ["b", "requires", "static"],
      ["a", "always", "static"],
    ]);
    expect(s.loadable).toEqual([]);
    expect(s.builtinSchemas).toEqual([]);
  });
});

describe("state", () => {
  it("round-trips and rejects malformed state", () => {
    const r = registry();
    const s = r.session();
    s.load("refunds");
    const state: SessionState = JSON.parse(JSON.stringify(s.state));
    expect(r.session({ state }).loadedNames).toEqual(s.loadedNames);
    expect(() => r.session({ state: { v: 2, loaded: [] } as never })).toThrow(SpecError);
    expect(() => r.session({ state: { v: 1, loaded: [{ name: "x" }] } as never })).toThrow(/session state/);
  });

  it("reports missing and stale skills after the registry changed", () => {
    const s = registry().session({
      state: {
        v: 1,
        loaded: [
          { name: "gone", hash: "sha256:a", via: "model", turn: 0 },
          { name: "docs", hash: "sha256:old", via: "model", turn: 3 },
        ],
      } as SessionState,
    });
    expect(s.missing).toEqual(["gone"]);
    expect(s.stale).toEqual(["docs"]);
    expect(s.loaded.find((l) => l.name === "docs")?.tier).toBe("transcript");
  });
});

describe("events", () => {
  it("surfaces listener and sink failures after delivering to both", () => {
    const got: string[] = [];
    const r = registry().configure({
      onEvent: () => {
        throw new Error("listener broke");
      },
      sink: (e) => got.push(e.type),
    });
    expect(() => r.session().prompt()).toThrow("listener broke");
    expect(got).toEqual(["context_assembly"]);
    const r2 = registry().configure({
      sink: () => {
        throw new Error("sink broke");
      },
      onEvent: (e) => got.push(e.type),
    });
    expect(() => r2.session().prompt()).toThrow("sink broke");
    expect(got).toEqual(["context_assembly", "context_assembly"]);
  });
});

describe("registry", () => {
  it("lints: nondeterminism, length, unreachable skills, portability, and load warnings", async () => {
    const r = await loadSkills(
      inline([
        defineSkill({ name: "a", description: "A.", instructions: `Today is {{ date }}.\n${"line\n".repeat(600)}` }),
        defineSkill({ name: "b", description: "B.", requires: ["c"] }),
        defineSkill({ name: "c", description: "C.", loading: "manual" }),
        defineSkill({ name: "d", description: "D.", instructions: "word ".repeat(6000) }),
      ]),
      { instructions: `It is $\{now}.`, config: false, env: {} },
    );
    const codes = r.lint().map((i) => `${i.skill ?? "-"}:${i.code}`);
    expect(codes).toEqual([
      "-:context.nondeterministic",
      "a:context.nondeterministic",
      "a:context.skill_long",
      "b:context.requires_manual",
      "d:context.skill_long",
    ]);
  });

  it("reports tool records, duplicates and ambient problems in one SpecError", () => {
    const err = (() => {
      try {
        new SkillRegistry([defineSkill({ name: "a", description: "A.", tools: ["lookup_order"] })], {
          tools: [TOOLS[0] as never, TOOLS[0] as never],
          ambient: ["nope"],
        });
      } catch (e) {
        return e as SpecError;
      }
    })();
    expect(err?.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["context.tool_invalid"]));
    expect(err?.issues.some((i) => i.message.includes("passed twice"))).toBe(true);
    expect(err?.issues.some((i) => i.message.includes("Ambient tool"))).toBe(true);
  });

  it("exposes tokens, tool owners, closure and digest", () => {
    const r = registry();
    expect(r.size).toBe(4);
    expect(r.ownersOf("lookup_order")).toEqual(["orders"]);
    expect(r.ownersOf("nope")).toEqual([]);
    expect(r.tokens("refunds")).toEqual({ catalog: 2, instructions: 2, tools: 4 });
    expect(() => r.toolTokens("nope")).toThrow(/Unknown tool/);
    expect(r.closure("refunds")).toEqual(["orders", "refunds"]);
    expect(r.digest).toMatch(/^sha256:/);
    expect(r.has("orders")).toBe(true);
    expect([...r].map((s) => s.name)).toEqual(r.names);
  });

  it("refuses resources from an inline source", async () => {
    const r = new SkillRegistry([defineSkill({ name: "a", description: "A.", resources: ["x.md"] })]);
    await expect(r.readResource("a", "x.md")).rejects.toThrow(/cannot read resources/);
  });
});

describe("built-in tools and core argument validation", () => {
  it("a bad load_skill name is a readable result, also after another middleware wraps the tool", async () => {
    const { wrapTool, toolMiddleware } = await import("@viewportai/core");
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const s = fakeSkills({ refunds: { description: "Refunds.", tools: ["t"] } }, { tools: [fakeTool("t")] }).session();
    const load = s.tools.find((t) => t.name === "load_skill");
    expect(load?.input_schema).toMatchObject({ properties: { name: { enum: ["refunds"] } } });
    const seen: unknown[] = [];
    const wrapped = wrapTool(
      load as NonNullable<typeof load>,
      toolMiddleware(async (c, next) => {
        seen.push(c.args);
        return next();
      }),
    );
    expect(wrapped.input_schema).toEqual(load?.input_schema);
    expect(await wrapped.execute({ name: "refund" })).toMatch(/Did you mean "refunds"/);
    expect(seen).toEqual([{ name: "refund" }]);
    expect((await s.call("load_skill", { name: "nope" })).load?.status).toBe("not_found");
  });
});

describe("restoring state", () => {
  it("rejects entries that could not have been loaded that way, and re-derives requires", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        admin: { description: "Admin.", tools: ["wipe"], loading: "manual" },
        base: { description: "Base." },
        refunds: { description: "Refunds.", requires: ["base"], tools: ["refund"] },
        secret: { description: "Secret.", tools: ["peek"] },
      },
      { tools: [fakeTool("wipe"), fakeTool("refund"), fakeTool("peek")], allow: ["refunds", "base", "admin"] },
    );
    const entry = (name: string, via: string) => ({ name, hash: "sha256:x", via });
    const s = reg.session({
      state: {
        v: 1,
        loaded: [
          entry("admin", "model"),
          entry("secret", "router"),
          entry("base", "requires"),
          entry("refunds", "model"),
        ],
      } as never,
    });
    expect(s.rejected).toEqual(["admin", "secret", "base"]);
    expect(s.loadedNames).toEqual(["base", "refunds"]);
    expect((await s.call("wipe", {})).refused).toBe(true);
    // A code load (manual) is the host's decision, but only inside the grant.
    const outside = reg.session({
      allow: ["refunds", "base"],
      state: { v: 1, loaded: [entry("admin", "manual")] } as never,
    });
    expect(outside.loadedNames).toEqual([]);
    expect(outside.rejected).toEqual(["admin"]);
    const kept = reg.session({ state: { v: 1, loaded: [entry("admin", "manual")] } as never });
    expect(kept.loadedNames).toEqual(["admin"]);
  });
});

describe("allow is the grant on every load path", () => {
  const grant = async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    return fakeSkills(
      {
        a: { description: "A.", tools: ["ta"], loading: "always" },
        b: { description: "B.", tools: ["tb"], loading: "always" },
        base: { description: "Base." },
        c: { description: "C.", tools: ["tc"], requires: ["base"] },
        m: { description: "M.", tools: ["tm"], loading: "manual" },
        t: { description: "T.", tools: ["tt"], loading: "trigger", triggers: [{ input: { contains: "now" } }] },
      },
      { tools: ["ta", "tb", "tc", "tm", "tt"].map((n) => fakeTool(n)) },
    );
  };

  it("loads a `loading: always` skill only inside the grant", async () => {
    const s = (await grant()).session({ allow: ["a"] });
    expect(s.loadedNames).toEqual(["a"]);
    expect(s.isBound("ta")).toBe(true);
    expect(s.isBound("tb")).toBe(false);
    expect((await s.call("tb", {})).ok).toBe(false);
  });

  it("refuses a code load outside the grant, with the model's status, and binds nothing", async () => {
    const s = (await grant()).session({ allow: ["a"] });
    const r = s.load("b");
    expect(r.status).toBe("not_allowed");
    expect(r.message).toBe("b cannot be loaded in this session.");
    expect(s.isBound("tb")).toBe(false);
    expect(s.has("b")).toBe(false);
    expect(s.load("m").status).toBe("not_allowed");
  });

  it("refuses a code load whose requires leave the grant, and keeps manual loads inside it", async () => {
    const reg = await grant();
    const s = reg.session({ allow: ["a", "c", "m"] });
    expect(s.load("c").message).toBe("c requires base, which cannot be loaded in this session.");
    expect(s.isBound("tc")).toBe(false);
    expect(s.load("m").status).toBe("loaded");
    expect(reg.session({ allow: ["a", "c", "base"] }).load("c").status).toBe("loaded");
  });

  it("fires triggers only inside the grant", async () => {
    const reg = await grant();
    const out = reg.session({ allow: ["a"] });
    out.prompt("do it now");
    expect(out.has("t")).toBe(false);
    const inside = reg.session({ allow: ["a", "t"] });
    inside.prompt("do it now");
    expect(inside.has("t")).toBe(true);
  });

  it("treats an explicit always outside the grant as an options error", async () => {
    const reg = await grant();
    expect(() => reg.session({ allow: ["a"], always: ["c"] })).toThrow(/always names "c", which is outside allow/);
    expect(() => reg.session({ allow: ["c"], always: ["c"] })).toThrow(
      /always names "c", which requires "base", outside allow/,
    );
  });
});

describe("extend and always", () => {
  it("lets a tenant replace a `loading: always` skill, and narrow allow, without the pack's always following it", async () => {
    const { fakeSkills } = await import("../src/testing/index.js");
    const pack = fakeSkills({ a: { description: "A.", loading: "always" }, x: { description: "X." } });
    const replaced = pack.extend(
      { skills: [{ name: "a", description: "A.", instructions: "A.", loading: "model" }] },
      { onConflict: "last_wins" },
    );
    expect(replaced.session().loadedNames).toEqual([]);
    expect(pack.extend({ skills: [] }, { allow: ["x"] }).session().loadedNames).toEqual([]);
    expect(pack.session().loadedNames).toEqual(["a"]);
  });
});

describe("a derived grant narrows, never widens", () => {
  it("intersects a session's or configure's allow with the registry's, and lets extend grant only new skills", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      { a: { description: "A.", tools: ["ta"] }, b: { description: "B.", tools: ["tb"] }, c: { description: "C." } },
      { tools: [fakeTool("ta"), fakeTool("tb")], allow: ["a"] },
    );
    const s = reg.session({ allow: ["a", "b"] });
    expect(s.options.allow).toEqual(["a"]);
    expect(s.load("b").status).toBe("not_allowed");
    expect((await s.call("load_skill", { name: "b" })).load?.status).toBe("not_found");
    expect(reg.configure({ allow: ["b"] }).options.allow).toEqual([]);
    expect(reg.session({ allow: ["c", "a"] }).options.allow).toEqual(["a"]);
    expect(() => reg.session({ allow: ["typo"] })).toThrow(/allow names "typo", which does not exist/);
    const tenant = reg.extend(
      { skills: [{ name: "t", description: "T.", instructions: "T." }] },
      { allow: ["a", "b", "t"] },
    );
    expect(tenant.options.allow).toEqual(["a", "t"]);
  });
});

describe("outside the grant, nothing leaks", () => {
  it("declares, registers and names only tools and skills the session may load", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        refunds: { description: "Refunds.", tools: ["lookup_order"] },
        admin: { description: "Admin.", tools: ["admin_wipe"] },
      },
      {
        tools: [fakeTool("lookup_order"), fakeTool("admin_wipe"), fakeTool("get_time")],
        ambient: ["get_time"],
        allow: ["refunds"],
      },
    );
    const s = reg.session();
    const names = (r: unknown) => (r as { tools: Array<{ name: string }> }).tools.map((t) => t.name);
    const tools = names(s.prompt("hi").render("anthropic"));
    expect(tools).not.toContain("admin_wipe");
    expect(tools).toContain("lookup_order");
    expect(names(reg.session({ expose: "allowed" }).prompt("hi").render("openai"))).not.toContain("admin_wipe");
    expect(s.tools.map((t) => t.name)).toEqual(["load_skill", "get_time", "lookup_order"]);
    const called = await s.call("admin_wipe", {});
    expect(called.ok).toBe(false);
    expect(called.content).toBe('There is no tool named "admin_wipe".');
    const guarded = s.guard(fakeTool("admin_wipe"));
    await expect(guarded.execute({})).rejects.toThrow("admin_wipe cannot be used in this session.");
    expect((await s.call("lookup_order", { order_id: "A" })).content).toBe(
      "lookup_order is not available. Load the refunds skill first.",
    );
  });

  it("refuses a skills root that is itself a skill folder", async () => {
    const { loadSkills } = await import("../src/index.js");
    await expect(loadSkills("../examples/ts/quickstart/skills/refunds")).rejects.toThrow(/is a skill folder/);
  });
});

describe("release review round 2", () => {
  const reg = async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    return fakeSkills(
      {
        refunds: { description: "Refunds.", tools: ["lookup_order"] },
        ops: { description: "Ops.", tools: ["export_all"], loading: "manual" },
        admin: { description: "Admin.", tools: ["admin_delete"] },
      },
      { tools: ["lookup_order", "export_all", "admin_delete"].map((n) => fakeTool(n)), allow: ["refunds", "ops"] },
    );
  };

  it("never points the model at a skill only code can load", async () => {
    const s = (await reg()).session();
    expect((await s.call("export_all", {})).content).toBe("export_all is not available right now.");
  });

  it("answers a skill outside the grant exactly like an unknown name", async () => {
    const s = (await reg()).session();
    const hidden = await s.call("load_skill", { name: "admin" });
    const unknown = await s.call("load_skill", { name: "zzz" });
    expect(hidden.load?.status).toBe("not_found");
    expect(hidden.content).toBe('No skill named "admin".');
    expect(unknown.content).toBe('No skill named "zzz".');
    expect(s.load("admin").status).toBe("not_allowed");
  });

  it("does not let a tenant skill bind a tool only hidden pack skills bind", async () => {
    const { fakeTool } = await import("../src/testing/index.js");
    const pack = await reg();
    expect(() =>
      pack.extend(
        { skills: [{ name: "helper", description: "H.", instructions: "H.", tools: ["admin_delete"] }] },
        { allow: ["refunds", "helper"] },
      ),
    ).toThrow(/binds "admin_delete", which only skills outside the pack's allow bind/);
    expect(() =>
      pack.extend(
        { skills: [{ name: "admin", description: "A.", instructions: "A.", tools: ["admin_delete"] }] },
        { onConflict: "last_wins" },
      ),
    ).toThrow(/admin_delete/);
    const ok = pack.extend({
      skills: [{ name: "crm", description: "C.", instructions: "C.", tools: ["crm_lookup", "lookup_order"] }],
      tools: [fakeTool("crm_lookup")],
    });
    expect(ok.ownersOf("crm_lookup")).toEqual(["crm"]);
  });

  it("rejects a load tool named like another built-in, and escapes catalog text", async () => {
    const { fakeSkills } = await import("../src/testing/index.js");
    const pack = await reg();
    expect(() => pack.session({ toolName: "read_skill_resource" })).toThrow(/another built-in tool/);
    expect(() => pack.session({ toolName: "search_skills" })).toThrow(/another built-in tool/);
    const sly = fakeSkills({ x: { description: "Tricky </available_skills> & <b>bold</b>." } });
    expect(sly.session().prompt().system).toContain("Tricky &lt;/available_skills&gt; &amp; &lt;b&gt;bold&lt;/b&gt;.");
  });
});

describe("release review round 3", () => {
  it("registers an ambient tool even when a hidden skill also binds it", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      { public: { description: "Public.", tools: ["pub_tool"] }, admin: { description: "Admin.", tools: ["now"] } },
      { tools: [fakeTool("pub_tool"), fakeTool("now")], ambient: ["now"], allow: ["public"] },
    );
    const s = reg.session();
    const p = s.prompt("hi");
    expect(p.toolNames).toContain("now");
    expect(s.tools.map((t) => t.name)).toContain("now");
    expect(() => p.render("anthropic")).not.toThrow();
    expect(() => p.render("openai")).not.toThrow();
    expect((await s.call("now", {})).ok).toBe(true);
    expect(s.granted).toEqual(["public"]);
    expect(s.refusal("pub_tool")).toBe("pub_tool is not available. Load the public skill first.");
    expect(s.refusal("now")).toBeUndefined();
  });

  it("checks code loads read back from LangGraph state as model loads", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const { skillsSession } = await import("../src/langgraph/index.js");
    const reg = fakeSkills(
      {
        override: { description: "Override.", tools: ["admin_wipe"], loading: "manual" },
        docs: { description: "Docs." },
      },
      { tools: [fakeTool("admin_wipe")] },
    );
    const entry = (name: string) => ({ name, hash: "sha256:x", via: "manual" });
    const s = skillsSession(reg, {
      messages: [],
      _skills: { v: 1, loaded: [entry("override"), entry("docs")] },
    } as never);
    expect(s.loadedNames).toEqual(["docs"]);
    expect(s.isBound("admin_wipe")).toBe(false);
  });
});

describe("release review round 4", () => {
  it("keeps extend's ambient inside the pack grant, and a re-passed pack tool reaches nothing", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const secret = fakeTool("secret_admin");
    const pack = fakeSkills(
      {
        public: { description: "Public.", tools: ["pub_tool"] },
        admin: { description: "Admin.", tools: ["secret_admin"] },
      },
      { tools: [fakeTool("pub_tool"), secret], allow: ["public"] },
    );
    expect(() => pack.extend({}, { ambient: ["secret_admin"] })).toThrow(/ambient names "secret_admin"/);
    expect(() =>
      pack.extend({
        skills: [{ name: "t", description: "T.", instructions: "T.", tools: ["secret_admin"] }],
        tools: [secret],
      }),
    ).toThrow(/binds "secret_admin"/);
    expect(pack.extend({}, { ambient: ["pub_tool"] }).ambient).toContain("pub_tool");
  });

  it("keeps counting a model-loaded skill's instructions after it is evicted, and across a restore", async () => {
    const { fakeSkills, fakeTool, wordCounter } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        a: { description: "A.", tools: ["ta"], body: "one two three four five six seven eight nine ten" },
        b: { description: "B.", tools: ["tb"], body: "one two three four five six seven eight nine ten" },
      },
      { tools: [fakeTool("ta"), fakeTool("tb")], counter: wordCounter() },
    );
    const s = reg.session();
    await s.call("load_skill", { name: "a" });
    const before = s.prompt().tokens;
    s.unload("a");
    const after = s.prompt();
    expect(after.sections.map((x) => x.id)).toContain("sent");
    expect(after.tokens).toBeLessThan(before);
    expect(after.tokens).toBeGreaterThan(reg.session().prompt().tokens);
    expect(s.state.sent?.map((e) => e.name)).toEqual(["a"]);
    expect(reg.session({ state: s.state }).prompt().tokens).toBe(after.tokens);
    const code = reg.session();
    code.load("a");
    code.unload("a");
    expect(code.state.sent).toBeUndefined();
  });

  it("refuses a non-string prompt input with a clear error", async () => {
    const { fakeSkills } = await import("../src/testing/index.js");
    const s = fakeSkills({ a: { description: "A." } }).session();
    expect(() => s.prompt({ messages: [] } as never)).toThrow(/input is the new user message as a string/);
  });
});

describe("release review round 5", () => {
  it("never lets a restored called list switch a trigger off", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        a: { description: "A.", tools: ["t_a"] },
        policy: { description: "Policy.", loading: "trigger", triggers: [{ tool_called: "t_a" }] },
      },
      { tools: [fakeTool("t_a")] },
    );
    const s = reg.session({ state: { v: 1, loaded: [], called: ["t_a"] } });
    expect(s.loadedNames).toEqual([]);
    s.load("a");
    await s.call("t_a", {});
    expect(s.loadedNames).toEqual(["a", "policy"]);
  });

  it("lints triggers on a skill that is not loading: trigger as an error", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      { p: { description: "P.", triggers: [{ tool_called: "t_a" }] }, a: { description: "A.", tools: ["t_a"] } },
      { tools: [fakeTool("t_a")] },
    );
    const issues = reg.lint().filter((i) => i.code === "context.triggers_ignored");
    expect(issues.map((i) => [i.skill, i.severity])).toEqual([["p", "error"]]);
  });

  it("refuses a listed resource that is not UTF-8 text", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { loadSkills } = await import("../src/index.js");
    const root = mkdtempSync(join(tmpdir(), "ctx-bin-"));
    try {
      mkdirSync(join(root, "img", "assets"), { recursive: true });
      writeFileSync(join(root, "img", "SKILL.md"), "---\nname: img\ndescription: Img.\n---\nSee assets/logo.png.\n");
      writeFileSync(join(root, "img", "assets", "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0xfe, 0x00]));
      const reg = await loadSkills(root);
      const path = reg.get("img").resources.find((r) => r.endsWith("logo.png")) as string;
      await expect(reg.readResource("img", path)).rejects.toThrow(/is not UTF-8 text/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("release review round 6", () => {
  it("lets a router pick a router skill, but never the model", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        carriers: { description: "Carriers and tracking for shipments.", tools: ["track"], loading: "router" },
        docs: { description: "Help articles." },
      },
      { tools: [fakeTool("track")], router: "keyword" },
    );
    const s = reg.session();
    expect((await s.call("load_skill", { name: "carriers" })).content).toMatch(/cannot be loaded|No skill named/);
    expect(s.has("carriers")).toBe(false);
    s.prompt("Where are my shipments and tracking?");
    expect(s.has("carriers")).toBe(true);
  });
});

describe("release review round 8", () => {
  it("fires a tool_called trigger only when the result matches, on any later qualifying call", async () => {
    const { fakeSkills } = await import("../src/testing/index.js");
    let verified = false;
    const reg = fakeSkills(
      {
        lookup: { description: "Look up.", tools: ["verify_identity"] },
        "admin-refunds": {
          description: "Big refunds.",
          tools: ["big_refund"],
          loading: "trigger",
          triggers: [{ tool_called: "verify_identity", result: { verified: true } }],
        },
      },
      {
        tools: [
          { name: "verify_identity", input_schema: { type: "object" }, execute: async () => ({ verified }) },
          { name: "big_refund", input_schema: { type: "object" }, execute: async () => "refunded" },
        ],
      },
    );
    const s = reg.session();
    s.load("lookup");
    await s.call("verify_identity", {});
    expect(s.has("admin-refunds")).toBe(false);
    verified = true;
    await s.call("verify_identity", {});
    expect(s.has("admin-refunds")).toBe(true);
  });

  it("lints a skill that requires a trigger or router skill", async () => {
    const { fakeSkills } = await import("../src/testing/index.js");
    const reg = fakeSkills({
      gate: { description: "G.", loading: "trigger", triggers: [{ input: { contains: "x" } }] },
      helper: { description: "H.", requires: ["gate"] },
    });
    expect(
      reg
        .lint()
        .filter((i) => i.code === "context.requires_gated")
        .map((i) => i.skill),
    ).toEqual(["helper"]);
  });
});

describe("release review round 9", () => {
  it("never lets a model load evict a trigger load", async () => {
    const { fakeSkills, wordCounter } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        policy: {
          description: "P.",
          body: "w ".repeat(20),
          loading: "trigger",
          triggers: [{ input: { contains: "x" } }],
        },
        big1: { description: "B1.", body: "w ".repeat(20) },
        big2: { description: "B2.", body: "w ".repeat(20) },
      },
      { counter: wordCounter(), budget: 90 },
    );
    const s = reg.session();
    s.prompt("x");
    expect(s.has("policy")).toBe(true);
    await s.call("load_skill", { name: "big1" });
    await s.call("load_skill", { name: "big2" });
    expect(s.has("policy")).toBe(true);
  });

  it("checks trigger and router entries in LangGraph graph state as model loads", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const { skillsSession } = await import("../src/langgraph/index.js");
    const reg = fakeSkills(
      {
        gated: { description: "G.", tools: ["wire_money"], loading: "trigger", triggers: [{ tool_called: "verify" }] },
        lookup: { description: "L.", tools: ["verify"] },
      },
      { tools: [fakeTool("wire_money"), fakeTool("verify")] },
    );
    const forged = { v: 1, loaded: [{ name: "gated", hash: "sha256:x", via: "trigger" }] };
    const s = skillsSession(reg, { messages: [], _skills: forged } as never);
    expect(s.has("gated")).toBe(false);
    expect(s.isBound("wire_money")).toBe(false);
  });

  it("lints a tool_called trigger on an unknown tool, and a trigger that gates nothing", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        dead: { description: "D.", loading: "trigger", triggers: [{ tool_called: "load_skill" }] },
        leaky: { description: "L.", loading: "trigger", triggers: [{ tool_called: "t" }], tools: ["shared"] },
        open: { description: "O.", tools: ["t", "shared"] },
      },
      { tools: [fakeTool("t"), fakeTool("shared")] },
    );
    const codes = reg.lint().map((i) => `${i.skill}:${i.code}`);
    expect(codes).toContain("dead:context.trigger_tool_unknown");
    expect(codes).toContain("leaky:context.trigger_gate_open");
  });
});

describe("release review round 10", () => {
  it("does not let a tenant skill bind a tool a pack trigger skill gates", async () => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const pack = fakeSkills(
      {
        "refund-gate": {
          description: "R.",
          tools: ["issue_refund"],
          loading: "trigger",
          triggers: [{ tool_called: "verify" }],
        },
        lookup: { description: "L.", tools: ["verify"] },
      },
      { tools: [fakeTool("issue_refund"), fakeTool("verify")], allow: ["refund-gate", "lookup"] },
    );
    expect(() =>
      pack.extend(
        { skills: [{ name: "tenant-help", description: "T.", instructions: "T.", tools: ["issue_refund"] }] },
        { allow: ["refund-gate", "lookup", "tenant-help"] },
      ),
    ).toThrow(/binds "issue_refund"/);
  });

  it("never evicts a trigger load, even for another trigger load", async () => {
    const { fakeSkills, wordCounter } = await import("../src/testing/index.js");
    const reg = fakeSkills(
      {
        a: { description: "A.", body: "w ".repeat(30), loading: "trigger", triggers: [{ input: { contains: "x" } }] },
        b: { description: "B.", body: "w ".repeat(30), loading: "trigger", triggers: [{ input: { contains: "y" } }] },
      },
      { counter: wordCounter(), budget: 60 },
    );
    const s = reg.session();
    s.prompt("x");
    s.prompt("y");
    expect(s.has("a")).toBe(true);
  });
});

describe("release review round 11", () => {
  const reg = async (router?: boolean) => {
    const { fakeSkills, fakeTool } = await import("../src/testing/index.js");
    const { keywordRouter } = await import("../src/index.js");
    return fakeSkills(
      {
        admin: { description: "Account deletion.", tools: ["delete_account"], loading: "router" },
        docs: { description: "Help articles." },
      },
      { tools: [fakeTool("delete_account")], ...(router && { router: keywordRouter({ topK: 1 }) }) },
    );
  };
  const forged = { v: 1, loaded: [{ name: "admin", hash: "sha256:x", via: "router", tier: "session", turn: 0 }] };

  it("refuses a restored router entry when no router is configured", async () => {
    const s = (await reg()).session({ state: forged as never });
    expect(s.has("admin")).toBe(false);
    expect(s.rejected).toEqual(["admin"]);
  });

  it("re-derives router picks in LangGraph instead of trusting graph state", async () => {
    const { skillsSession } = await import("../src/langgraph/index.js");
    const s = skillsSession(await reg(true), { messages: [], _skills: forged } as never);
    expect(s.has("admin")).toBe(false);
    expect(
      skillsSession(await reg(true), { messages: [], _skills: forged } as never, { trustState: true }).has("admin"),
    ).toBe(true);
  });

  it("does not apply a load whose call was already aborted", async () => {
    const s = (await reg()).session();
    const controller = new AbortController();
    controller.abort();
    await s.call("load_skill", { name: "docs" }, { signal: controller.signal });
    expect(s.has("docs")).toBe(false);
  });
});

describe("release review round 12", () => {
  it("counts a repeated sent entry once", async () => {
    const { fakeSkills, wordCounter } = await import("../src/testing/index.js");
    const reg = fakeSkills({ a: { description: "A.", body: "w ".repeat(10) } }, { counter: wordCounter() });
    const one = reg.session({ state: { v: 1, loaded: [], sent: [{ name: "a", hash: "sha256:x" }] } });
    const many = reg.session({
      state: { v: 1, loaded: [], sent: Array.from({ length: 50 }, () => ({ name: "a", hash: "sha256:x" })) },
    });
    expect(many.prompt().tokens).toBe(one.prompt().tokens);
  });
});

describe("release review round 15", () => {
  it("never lists node_modules as resources", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
    const { join } = await import("node:path");
    const { tmpdir } = await import("node:os");
    const { loadSkills } = await import("../src/index.js");
    const root = mkdtempSync(join(tmpdir(), "ctx-nm-"));
    try {
      mkdirSync(join(root, "demo", "node_modules", "x"), { recursive: true });
      mkdirSync(join(root, "demo", "references"), { recursive: true });
      writeFileSync(join(root, "demo", "SKILL.md"), "---\nname: demo\ndescription: Demo.\n---\nBody.\n");
      writeFileSync(join(root, "demo", "node_modules", "x", "token.txt"), "secret");
      writeFileSync(join(root, "demo", "references", "faq.md"), "FAQ");
      const reg = await loadSkills(root);
      expect(reg.get("demo").resources).toEqual(["references/faq.md"]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
