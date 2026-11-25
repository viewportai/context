import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { main, parseArgs } from "../src/cli.js";
import { skillsDir } from "../src/testing/index.js";

const run = async (argv: string[], cwd?: string) => {
  let out = "";
  let err = "";
  const code = await main(argv, {
    stdout: (t) => (out += t),
    stderr: (t) => (err += t),
    cwd: cwd ?? process.cwd(),
    env: {},
  });
  return { code, out, err };
};

const fixture = () =>
  skillsDir({
    refunds: {
      description: "Refund orders. Use for money back.",
      tools: ["issue_refund", "lookup_order"],
      requires: ["voice"],
      body: "Refund carefully.",
    },
    voice: { description: "Tone.", loading: "always", body: "Be kind." },
    docs: { description: "Answer from the docs.", tools: ["search_docs"], body: "Cite {{ now }} sources." },
  });

describe("viewport-context CLI", () => {
  it("prints usage", async () => {
    expect((await run([])).code).toBe(2);
    expect((await run(["--help"])).out).toContain("Usage: viewport-context");
    expect((await run(["help"])).code).toBe(0);
    expect((await run(["-h"])).code).toBe(0);
    const bad = await run(["frobnicate"]);
    expect(bad.code).toBe(2);
    expect(bad.err).toContain('Unknown command "frobnicate"');
    expect((await run(["prompt", "--input"])).err).toContain("--input needs a value");
  });

  it("parses flags", () => {
    const a = parseArgs(["prompt", "skills", "--load", "a", "--load=b,c", "--portable", "--input", "hi"]);
    expect(a.command).toBe("prompt");
    expect(a.positional).toEqual(["skills"]);
    expect(a.flags.get("load")).toEqual(["a", "b,c"]);
    expect(a.flags.get("portable")).toEqual(["true"]);
  });

  it("lint reports warnings, portable errors and invalid skills", async () => {
    const dir = await fixture();
    const ok = await run(["lint", dir]);
    expect(ok.code).toBe(0);
    expect(ok.out).toContain("warning context.nondeterministic");
    expect(ok.out).toMatch(/3 skills, 0 errors, 1 warnings/);
    const portable = await run(["lint", dir, "--portable"]);
    expect(portable.code).toBe(1);
    expect(portable.out).toContain("error context.not_portable tools");
    const json = JSON.parse((await run(["lint", dir, "--json"])).out);
    expect(json).toMatchObject({ skills: 3, errors: 0, warnings: 1 });
    await writeFile(join(dir, "docs", "SKILL.md"), "---\nname: docs\ndescripton: typo\n---\n");
    const broken = await run(["lint", dir]);
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/SKILL\.md:3:1 error unknown_key descripton/);
  });

  it("inspect prints a token table", async () => {
    const dir = await fixture();
    const r = await run(["inspect", dir, "--counter", "estimate"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^skill\s+loading\s+priority\s+catalog\s+instructions\s+tools\s+binds/);
    expect(r.out).toMatch(/refunds\s+model\s+50/);
    expect(r.out).toMatch(/voice\s+always\s+90/);
    expect(r.out).toContain("counter: estimate");
  });

  it("prompt prints the request, explained or rendered", async () => {
    const dir = await fixture();
    const r = await run(["prompt", dir, "--load", "refunds", "--input", "hi"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("session    skill:refunds");
    expect(r.out).toContain('<skill name="refunds">');
    const rendered = JSON.parse((await run(["prompt", dir, "--render", "anthropic", "--expose", "bound"])).out);
    expect(rendered.tools.map((t: { name: string }) => t.name)).toEqual(["load_skill"]);
    const over = await run(["prompt", dir, "--budget", "5", "--load", "docs,nope"]);
    expect(over.code).toBe(1);
    expect((await run(["prompt", dir, "--budget", "x"])).code).toBe(2);
    expect((await run(["prompt", dir, "--expose", "x"])).code).toBe(2);
    const missing = await run(["prompt", join(dir, "nope")]);
    expect(missing.code).toBe(1);
    expect(missing.err).toContain("does not exist");
  });

  it("prompt reports loads that do not fit", async () => {
    const dir = await fixture();
    const r = await run(["prompt", dir, "--budget", "200", "--load", "refunds"]);
    expect(r.err).toMatch(/refunds: Loading refunds needs/);
  });

  it("export writes portable copies", async () => {
    const dir = await fixture();
    const out = await mkdtemp(join(tmpdir(), "viewport-cli-export-"));
    const r = await run(["export", dir, "--portable", "--out", out]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("wrote 6 files");
    expect(await readFile(join(out, "refunds", "agents", "viewport.yaml"), "utf8")).toBe(
      'tools: ["issue_refund","lookup_order"]\nrequires: ["voice"]\n',
    );
    expect((await run(["export", dir])).code).toBe(2);
  });

  it("uses the configured skills directory by default", async () => {
    const dir = await fixture();
    const project = await mkdtemp(join(tmpdir(), "viewport-cli-"));
    await writeFile(
      join(project, "viewport.config.mjs"),
      `export default { context: { skills: ${JSON.stringify(dir)} } };`,
    );
    expect((await run(["lint"], project)).out).toContain("3 skills");
    let out = "";
    await main(["lint"], {
      stdout: (t) => (out += t),
      stderr: () => {},
      cwd: project,
      env: { VIEWPORT_CONTEXT_SKILLS: dir },
    });
    expect(out).toContain("3 skills");
    const empty = await mkdtemp(join(tmpdir(), "viewport-cli-"));
    expect((await run(["lint"], empty)).err).toContain("does not exist");
  });
});
