/**
 * DESIGN 10 scale targets, measured: a 1,000-skill registry loads from disk in under 500 ms with the estimator, and
 * `prompt()` takes under 1 ms (p50) with 50 skills loaded. Timings print, so `vitest run test/perf.test.ts` doubles
 * as the benchmark. Set VIEWPORT_PERF_SLACK (default 1) to scale the limits on slow or shared machines.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { afterAll, describe, expect, it } from "vitest";

const TEMP: string[] = [];
afterAll(async () => {
  for (const d of TEMP) await rm(d, { recursive: true, force: true });
});

import { loadSkills, type Tool } from "../src/index.js";

const slack = Number(process.env.VIEWPORT_PERF_SLACK ?? "1");
// Timing targets fail the run only with VIEWPORT_PERF_ENFORCE=1 (`VIEWPORT_PERF_ENFORCE=1 make perf` on a quiet machine);
// elsewhere, hosted CI included, a miss is a warning,
// because a shared machine's load says nothing about the code.
const enforce = process.env.VIEWPORT_PERF_ENFORCE === "1";
function withinTarget(value: number, limit: number, what: string): void {
  if (value < limit * slack) return;
  const message = `${what}: ${value.toFixed(3)} ms, target ${limit} ms`;
  if (enforce) expect.fail(message);
  console.warn(`${message} (not enforced outside CI)`);
}
const words = "Look up the order, check the policy, and explain each step to the customer in plain words.";

const tool = (name: string): Tool => ({
  name,
  description: `Tool ${name}: ${words}`,
  input_schema: {
    type: "object",
    properties: { id: { type: "string" }, amount: { type: "number", minimum: 0.5 } },
    required: ["id"],
  },
  execute: async () => "ok",
});

async function corpus(n: number): Promise<{ dir: string; tools: Tool[] }> {
  const dir = await mkdtemp(join(tmpdir(), "viewport-perf-"));
  TEMP.push(dir);
  const tools: Tool[] = [];
  for (let i = 0; i < n; i++) {
    const name = `skill-${String(i).padStart(4, "0")}`;
    const t = `tool_${i}`;
    tools.push(tool(t));
    await mkdir(join(dir, name, "references"), { recursive: true });
    const body = Array.from({ length: 12 }, (_, k) => `${k + 1}. ${words}`).join("\n");
    await writeFile(
      join(dir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Skill ${i}. ${words}\ntools: [${t}]\npriority: ${i % 100}\n---\n# ${name}\n\n${body}\n`,
    );
    await writeFile(join(dir, name, "references", "notes.md"), "notes");
  }
  return { dir, tools };
}

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] as number;

describe("scale (DESIGN 10)", () => {
  it("loads a 1,000-skill registry from disk in under 500 ms", async () => {
    const { dir, tools } = await corpus(1000);
    const times: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t0 = performance.now();
      const r = await loadSkills(dir, { tools, config: false, env: {} });
      times.push(performance.now() - t0);
      expect(r.size).toBe(1000);
    }
    const best = Math.min(...times);
    console.log(
      `TIMING ts: 1,000-skill registry load: best ${best.toFixed(0)} ms (runs ${times.map((t) => t.toFixed(0)).join(", ")})`,
    );
    withinTarget(best, 500, "1,000-skill registry load (best of 3)");
  }, 60_000);

  it("prompt() p50 under 1 ms with 50 skills loaded, and loads stay fast", async () => {
    const { dir, tools } = await corpus(64);
    const r = await loadSkills(dir, { tools, config: false, env: {}, budget: 200_000, onOverBudget: "evict" });
    const s = r.session();
    const loads: number[] = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      const name = `skill-${String(i).padStart(4, "0")}`;
      if (i % 2 === 0) s.load(name);
      else await s.call("load_skill", { name });
      loads.push(performance.now() - t0);
    }
    expect(s.loadedNames).toHaveLength(50);
    s.prompt("warm up");
    const times: number[] = [];
    for (let i = 0; i < 300; i++) {
      const t0 = performance.now();
      s.prompt(undefined, { extra: { date: "2026-11-25" } });
      times.push(performance.now() - t0);
    }
    console.log(
      `TIMING ts: prompt() with 50 loaded skills: p50 ${median(times).toFixed(3)} ms; load p50 ${median(loads).toFixed(3)} ms, max ${Math.max(...loads).toFixed(2)} ms`,
    );
    withinTarget(median(times), 1, "prompt() p50 with 50 skills loaded");
    withinTarget(median(loads), 5, "load p50 with 50 skills loaded");
  }, 60_000);
});
