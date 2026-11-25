// Viewport Context benchmark, offline arm (DESIGN.md section 12). Run: `make bench-ts` (after `make build`).
//
// For each of the 50 corpus tasks we replay its ground-truth trajectory (load each skill, make each tool call,
// answer) through the real engine and measure the input tokens Context is responsible for on every model call:
// system prompt, tool schemas, and skill instructions returned by load_skill. Tool results and the user's words are
// identical across arms, so they are left out (the ratio is of Context's share, not the whole request).
//
// Arms: all-upfront (every schema and every skill's instructions in the system prompt), all-tools-catalog (every
// schema plus catalog and load_skill: disclosure without binding), bound, deferred (Anthropic) and allowed (OpenAI).
// Cache invalidations are counted on the rendered requests (any change to the tools array or a cached system block).
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  counters,
  countTool,
  loadSkills,
  normalizeText,
  SkillRegistry,
  type TokenCounter,
  type Tool,
} from "@viewportai/context";
import { call, load, type Run, say, script } from "@viewportai/context/testing";
import { loadYaml } from "@viewportai/core/yaml";

const here = dirname(fileURLToPath(import.meta.url));
const corpus = join(here, "corpus");
const date = new Date().toISOString().slice(0, 10);

interface Task {
  id: string;
  input: string;
  skills: string[];
  tool_calls: string[];
}

const tools: Tool[] = readdirSync(join(corpus, "tools"))
  .filter((f) => f.endsWith(".json"))
  .sort()
  .flatMap((f) => JSON.parse(readFileSync(join(corpus, "tools", f), "utf8")).tools)
  .map((t: { corpus_name: string; description?: string; inputSchema: Record<string, unknown> }) => ({
    name: t.corpus_name,
    description: t.description ?? "",
    input_schema: t.inputSchema,
    execute: async () => "ok",
  }));
const tasks = loadYaml<{ tasks: Task[] }>(readFileSync(join(corpus, "tasks.yaml"), "utf8")).value.tasks;
const instructions = normalizeText(readFileSync(join(corpus, "base_instructions.md"), "utf8"));

const ARMS = ["all-upfront", "all-tools-catalog", "bound", "deferred", "allowed"] as const;
type Arm = (typeof ARMS)[number];

interface TaskResult {
  id: string;
  calls: number;
  /** Context tokens per model call, summed over the trajectory, per arm. */
  total: Record<Arm, number>;
  /** Largest single-call context, per arm. */
  peak: Record<Arm, number>;
  invalidations: Record<Arm, number>;
}

async function measure(counter: TokenCounter, size?: number) {
  const all = await loadSkills(join(corpus, "skills"), { tools, counter, instructions, unbound: "ambient" });
  // A catalog of the first `size` skills by name, with only the tools those skills bind (so all-upfront is fair).
  // Closed under `requires`, so a subset can be larger than `size`; the curve reports the real count.
  const names = [
    ...new Set(all.names.slice(0, size ?? all.names.length).flatMap((n) => [...all.closure(n), n])),
  ].sort();
  const bound = new Set(names.flatMap((n) => all.get(n).tools));
  const scoped = size === undefined ? tools : tools.filter((t) => bound.has(t.name));
  const base =
    size === undefined
      ? all
      : new SkillRegistry(
          names.map((n) => all.get(n)),
          { tools: scoped, counter, instructions, unbound: "ambient" },
        );
  const inScope = tasks.filter((t) => t.skills.every((s) => names.includes(s)));
  const allSchemas = scoped.reduce((n, t) => n + countTool(counter, t), 0);
  const upfront =
    counter.count(instructions) + names.reduce((n, s) => n + counter.count(all.get(s).instructions), 0) + allSchemas;
  const regs = {
    bound: base.configure({ expose: "bound" }),
    deferred: base.configure({ expose: "deferred" }),
    allowed: base.configure({ expose: "allowed" }),
  };

  const results: TaskResult[] = [];
  for (const task of inScope) {
    const s = () => script(...task.skills.map(load), ...task.tool_calls.map((t) => call(t, {})), say("Done."));
    const runs: Record<"bound" | "deferred" | "allowed", Run> = {
      bound: await s().run(regs.bound.session(), task.input),
      deferred: await s().run(regs.deferred.session(), task.input),
      allowed: await s().run(regs.allowed.session(), task.input),
    };
    const perCall = (arm: Arm): number[] =>
      runs.bound.prompts.map((p, i) => {
        const bound = p.tokens;
        const unboundSchemas = allSchemas - p.tools.reduce((n, t) => n + countTool(counter, t), 0);
        switch (arm) {
          case "all-upfront":
            return upfront;
          case "bound":
            return bound;
          // Deferred definitions are sent but not loaded into context; what the model reads equals `bound`.
          case "deferred":
            return runs.deferred.prompts[i]?.tokens ?? bound;
          default:
            // all-tools-catalog and allowed: every schema is sent.
            return bound + Math.max(0, unboundSchemas);
        }
      });
    const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
    const r = {} as TaskResult;
    r.id = task.id;
    r.calls = runs.bound.prompts.length;
    r.total = Object.fromEntries(ARMS.map((a) => [a, sum(perCall(a))])) as Record<Arm, number>;
    r.peak = Object.fromEntries(ARMS.map((a) => [a, Math.max(...perCall(a))])) as Record<Arm, number>;
    r.invalidations = {
      "all-upfront": 0,
      "all-tools-catalog": 0,
      bound: runs.bound.cacheInvalidationsFor("anthropic"),
      deferred: runs.deferred.cacheInvalidationsFor("anthropic"),
      allowed: runs.allowed.cacheInvalidationsFor("openai"),
    };
    results.push(r);
  }
  return { skills: names.length, tools: scoped.length, tasks: results };
}

const quantile = (xs: number[], q: number) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))] ?? 0;
};

function summarize(tasks: TaskResult[]) {
  return Object.fromEntries(
    ARMS.map((arm) => {
      const ratio = tasks.map((t) => t.total["all-upfront"] / t.total[arm]);
      return [
        arm,
        {
          tokens_per_task: {
            median: quantile(
              tasks.map((t) => t.total[arm]),
              0.5,
            ),
            p90: quantile(
              tasks.map((t) => t.total[arm]),
              0.9,
            ),
          },
          reduction_vs_upfront: { median: +quantile(ratio, 0.5).toFixed(2), p90: +quantile(ratio, 0.9).toFixed(2) },
          cache_invalidations: {
            median: quantile(
              tasks.map((t) => t.invalidations[arm]),
              0.5,
            ),
            max: Math.max(...tasks.map((t) => t.invalidations[arm])),
          },
        },
      ];
    }),
  );
}

const out: Record<string, unknown> = {};
const lines: string[] = [];
for (const [name, counter] of [
  ["estimate", counters.estimate()],
  ["tiktoken:o200k_base", await counters.tiktoken("o200k_base")],
] as const) {
  const full = await measure(counter);
  const curve = [];
  for (const size of [5, 10, 20, 30, full.skills]) {
    const r = await measure(counter, size);
    if (r.tasks.length === 0) continue;
    curve.push({
      skills: size,
      tasks: r.tasks.length,
      reduction_bound_median: summarize(r.tasks).bound.reduction_vs_upfront.median,
    });
  }
  const summary = summarize(full.tasks);
  out[name] = {
    corpus: { skills: full.skills, tools: full.tools, tasks: full.tasks.length },
    summary,
    curve,
    tasks: full.tasks,
  };
  lines.push(
    `## Counter: ${name}`,
    "",
    `Corpus: ${full.skills} skills, ${full.tools} tools, ${full.tasks.length} tasks.`,
    "",
  );
  lines.push(
    "| Arm | Context tokens per task (median / p90) | Reduction vs all-upfront (median / p90) | Cache invalidations per task (median / max) |",
  );
  lines.push("|---|---|---|---|");
  for (const arm of ARMS) {
    const s = summary[arm] as ReturnType<typeof summarize>[Arm];
    lines.push(
      `| ${arm} | ${s.tokens_per_task.median.toLocaleString("en-US")} / ${s.tokens_per_task.p90.toLocaleString("en-US")} | ${s.reduction_vs_upfront.median}x / ${s.reduction_vs_upfront.p90}x | ${s.cache_invalidations.median} / ${s.cache_invalidations.max} |`,
    );
  }
  lines.push(
    "",
    "Reduction (bound, median) by catalog size, first N skills by name, tasks whose skills are all in the subset:",
    "",
  );
  lines.push("| Skills | Tasks | Reduction |", "|---|---|---|");
  for (const c of curve) lines.push(`| ${c.skills} | ${c.tasks} | ${c.reduction_bound_median}x |`);
  lines.push("");
}

mkdirSync(join(here, "results"), { recursive: true });
writeFileSync(join(here, "results", `${date}-offline.json`), `${JSON.stringify({ date, ...out }, null, 2)}\n`);
writeFileSync(
  join(here, "RESULTS.md"),
  [
    "# Benchmark results (offline arm)",
    "",
    `Generated by \`bench/run.ts\` on ${date}. Do not edit. Raw data: \`bench/results/${date}-offline.json\`.`,
    "",
    "What is measured: the input tokens Context is responsible for (system prompt, tool schemas, skill instructions",
    "returned by load_skill), summed over every model call of each task's ground-truth trajectory. Tool results and",
    "user messages are the same in every arm and are left out, so these ratios are of Context's share of a request,",
    "not of the whole bill. No model was called: this says nothing about task quality. The live arm (DESIGN 12) does.",
    "`deferred` is not measured separately: by construction the model reads the same tokens as under `bound`",
    "(deferred definitions are sent but not loaded into context), so its token rows equal `bound`; only its cache",
    "invalidations differ. `allowed` and `all-tools-catalog` send every schema; `allowed` keeps them cached.",
    "",
    "Corpus caveat: the Notion server is about half of all tool-schema tokens (21.5k of 44.3k o200k tokens) because",
    "its schemas repeat a large `$defs` block per tool. That is the server's real shape, and it raises the",
    "all-upfront baseline; the catalog-size curve below shows how the ratio depends on which tools are in scope.",
    "",
    ...lines,
  ].join("\n"),
);
console.log(lines.join("\n"));
