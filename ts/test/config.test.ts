import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SpecError } from "@viewportai/core";
import { afterAll, describe, expect, it } from "vitest";

const TEMP: string[] = [];
afterAll(async () => {
  for (const d of TEMP) await rm(d, { recursive: true, force: true });
});

import { ContextError, defineConfig, envConfig, loadConfig, loadSkills } from "../src/index.js";
import { skillsDir } from "../src/testing/index.js";
import { TOOLS } from "./helpers.js";

const project = async (files: Record<string, string>): Promise<string> => {
  const dir = await mkdtemp(join(tmpdir(), "viewport-config-"));
  TEMP.push(dir);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(join(dir, rel, ".."), { recursive: true });
    await writeFile(join(dir, rel), text);
  }
  return dir;
};

const skill = (name: string, extra = "") =>
  `---\nname: ${name}\ndescription: The ${name} skill.\n${extra}---\nBody of ${name}.\n`;

describe("envConfig", () => {
  it("reads VIEWPORT_CONTEXT_* and validates them", () => {
    expect(envConfig({})).toEqual({});
    expect(
      envConfig({
        VIEWPORT_CONTEXT_BUDGET: "8000",
        VIEWPORT_CONTEXT_COUNTER: "words",
        VIEWPORT_CONTEXT_EXPOSE: "deferred",
        VIEWPORT_CONTEXT_SKILLS: "a, b,,c",
      }),
    ).toEqual({ budget: 8000, counter: "words", expose: "deferred", skills: ["a", "b", "c"] });
    expect(() => envConfig({ VIEWPORT_CONTEXT_BUDGET: "lots" })).toThrow(/VIEWPORT_CONTEXT_BUDGET/);
    expect(() => envConfig({ VIEWPORT_CONTEXT_EXPOSE: "everything" })).toThrow(ContextError);
  });
  it("defaults to process.env", () => {
    expect(envConfig()).toBeTypeOf("object");
  });
});

describe("config file", () => {
  it("defineConfig is the identity", () => {
    const c = { context: { budget: 10 } };
    expect(defineConfig(c)).toBe(c);
  });

  it("finds nothing in an empty directory", async () => {
    expect(await loadConfig({ cwd: await project({}) })).toEqual({ file: undefined, context: {} });
  });

  it("loads a .mjs config and resolves skills relative to it", async () => {
    const dir = await project({
      "viewport.config.mjs": `export default { context: { skills: "my-skills", budget: 900 }, evals: {} };`,
    });
    const { file, context } = await loadConfig({ cwd: dir });
    expect(file).toBe(join(dir, "viewport.config.mjs"));
    expect(context).toEqual({ skills: [join(dir, "my-skills")], budget: 900 });
  });

  it("loads a .ts config through jiti", async () => {
    const dir = await project({
      "viewport.config.ts": `const budget: number = 1234;\nexport default { context: { budget, counter: "words", counters: { words: () => ({ name: "words", count: (t: string) => t.split(" ").length }) } } };`,
    });
    const { context } = await loadConfig({ cwd: dir });
    expect(context.budget).toBe(1234);
    expect(typeof context.counters?.words).toBe("function");
  });

  it("names a file explicitly, and fails clearly when it is missing or broken", async () => {
    const dir = await project({
      "conf/x.mjs": `export default { context: { expose: "bound" } };`,
      "bad.mjs": "export default {",
      "worse.mjs": `export default { context: { budgett: 1, expose: "x", catalogLimit: -1, always: "a", skills: 3, budget: -5 } };`,
    });
    expect((await loadConfig({ cwd: dir, file: "conf/x.mjs" })).context).toEqual({ expose: "bound" });
    await expect(loadConfig({ cwd: dir, file: "nope.mjs" })).rejects.toThrow(/does not exist/);
    await expect(loadConfig({ cwd: dir, file: "bad.mjs" })).rejects.toThrow(/Could not load/);
    const err = (await loadConfig({ cwd: dir, file: "worse.mjs" }).catch((e: unknown) => e)) as SpecError;
    expect(err).toBeInstanceOf(SpecError);
    expect(err.issues.map((i) => i.path)).toEqual(
      expect.arrayContaining([
        "context.budgett",
        "context.expose",
        "context.catalogLimit",
        "context.always",
        "context.skills",
        "context.budget",
      ]),
    );
    expect(err.issues.find((i) => i.path === "context.budgett")?.suggestion).toBe("budget");
  });

  it("rejects a context key that is not an object, and accepts a config without one", async () => {
    const dir = await project({
      "a.mjs": `export default { context: 5 };`,
      "b.mjs": `export default { evals: {} };`,
      "c.mjs": `export default 7;`,
    });
    await expect(loadConfig({ cwd: dir, file: "a.mjs" })).rejects.toThrow(SpecError);
    expect((await loadConfig({ cwd: dir, file: "b.mjs" })).context).toEqual({});
    expect((await loadConfig({ cwd: dir, file: "c.mjs" })).context).toEqual({});
  });
});

describe("loadSkills precedence: arguments > environment > config file > defaults", () => {
  it("uses the default skills folder and the config file", async () => {
    const dir = await project({
      "skills/a/SKILL.md": skill("a"),
      "viewport.config.mjs": `export default { context: { budget: 500, expose: "bound", router: "keyword:1" } };`,
    });
    const r = await loadSkills(undefined, { cwd: dir, env: {} });
    expect(r.names).toEqual(["a"]);
    expect(r.options.budget).toEqual({ input_tokens: 500 });
    expect(r.options.expose).toBe("bound");
    expect(r.options.router?.name).toBe("keyword");
  });

  it("environment beats the file, arguments beat both, undefined never overrides", async () => {
    const dir = await project({
      "skills/a/SKILL.md": skill("a"),
      "other/b/SKILL.md": skill("b"),
      "viewport.config.mjs": `export default { context: { budget: 500, expose: "bound", skills: ["skills"] } };`,
    });
    const r = await loadSkills(undefined, {
      cwd: dir,
      env: { VIEWPORT_CONTEXT_BUDGET: "700", VIEWPORT_CONTEXT_SKILLS: join(dir, "other") },
      expose: undefined,
    });
    expect(r.names).toEqual(["b"]);
    expect(r.options.budget).toEqual({ input_tokens: 700 });
    expect(r.options.expose).toBe("bound");
    const s = await loadSkills(undefined, { cwd: dir, env: { VIEWPORT_CONTEXT_BUDGET: "700" }, budget: 900 });
    expect(s.names).toEqual(["a"]);
    expect(s.options.budget).toEqual({ input_tokens: 900 });
  });

  it("config: false skips the file; counters registered in config resolve by name", async () => {
    const dir = await project({
      "skills/a/SKILL.md": skill("a"),
      "viewport.config.mjs": `export default { context: { counter: "chars", counters: { chars: () => ({ name: "chars", count: (t) => t.length }) } } };`,
    });
    expect((await loadSkills(undefined, { cwd: dir, env: {} })).options.counter.name).toBe("chars");
    expect((await loadSkills(undefined, { cwd: dir, env: {}, config: false })).options.counter.name).toBe("estimate");
  });

  it("discover: agents adds .agents/skills and .claude/skills; earlier sources shadow later ones", async () => {
    const dir = await project({
      ".agents/skills/x/SKILL.md": skill("x"),
      ".claude/skills/x/SKILL.md": skill("x"),
      ".claude/skills/y/SKILL.md": skill("y"),
    });
    const r = await loadSkills(undefined, { cwd: dir, env: {}, discover: "agents" });
    expect(r.names).toEqual(expect.arrayContaining(["x", "y"]));
    expect(r.warnings.map((w) => w.code)).toContain("context.skill_shadowed");
  });

  it("resolves relative directories against cwd", async () => {
    const dir = await skillsDir({ a: { description: "A." } });
    expect((await loadSkills(".", { cwd: dir, config: false, tools: [] })).names).toEqual(["a"]);
    await expect(loadSkills("skills", { cwd: dir, config: false, tools: TOOLS })).rejects.toThrow(/does not exist/);
  });
});
