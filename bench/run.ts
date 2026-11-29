// Viewport Context benchmark, offline arm (DESIGN.md section 12). Run: `make bench` (after `make build`), which writes
// to bench/out/ (untracked). `make bench-update` passes --update to refresh the committed bench/RESULTS.md and
// bench/results/.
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
const now = new Date();
const date = [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
const update = process.argv.includes("--update");
const outDir = update ? here : join(here, "out");
const outRel = update ? "bench" : "bench/out";

interface Task {
  id: string;
  input: string;
  skills: string[];
  tool_calls: string[];
}

/** Which MCP server (corpus file) each tool came from, for the run without one server. */
const serverOf = new Map<string, string>();
const tools: Tool[] = readdirSync(join(corpus, "tools"))
  .filter((f) => f.endsWith(".json"))
  .sort()
  .flatMap((f) =>
    (JSON.parse(readFileSync(join(corpus, "tools", f), "utf8")).tools as Array<{ corpus_name: string }>).map((t) => {
      serverOf.set(t.corpus_name, f.replace(/\.json$/, ""));
      return t;
    }),
  )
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

async function measure(counter: TokenCounter, size?: number, without?: string) {
  const all = await loadSkills(join(corpus, "skills"), { tools, counter, instructions, unbound: "ambient" });
  // A catalog of the first `size` skills by name, with only the tools those skills bind (so all-upfront is fair).
  // Closed under `requires`, so a subset can be larger than `size`; the curve reports the real count. `without`
  // drops every skill that binds a tool of that server, and every skill that requires one of those.
  const dropped = new Set(
    all.names.filter((n) => without !== undefined && all.get(n).tools.some((t) => serverOf.get(t) === without)),
  );
  const names = [...new Set(all.names.slice(0, size ?? all.names.length).flatMap((n) => [...all.closure(n), n]))]
    .filter((n) => !all.closure(n).some((d) => dropped.has(d)))
    .sort();
  const subset = size !== undefined || without !== undefined;
  const bound = new Set(names.flatMap((n) => all.get(n).tools));
  const scoped = subset ? tools.filter((t) => bound.has(t.name)) : tools;
  const base = !subset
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
/** Median `bound` reduction per counter, full corpus and without Notion, for the summary at the top. */
const headline: Record<string, { full: number; noNotion: number }> = {};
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
  // The Notion server is about half of all schema tokens (its schemas repeat a large $defs block per tool), so show
  // the same measurement without it.
  const noNotion = await measure(counter, undefined, "notion");
  const noNotionSummary = summarize(noNotion.tasks);
  headline[name] = {
    full: summary.bound.reduction_vs_upfront.median,
    noNotion: noNotionSummary.bound.reduction_vs_upfront.median,
  };
  out[name] = {
    corpus: { skills: full.skills, tools: full.tools, tasks: full.tasks.length },
    summary,
    curve,
    without_notion: {
      corpus: { skills: noNotion.skills, tools: noNotion.tools, tasks: noNotion.tasks.length },
      summary: noNotionSummary,
    },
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
  lines.push(
    "",
    `Without the Notion server (${noNotion.skills} skills, ${noNotion.tools} tools, ${noNotion.tasks.length} tasks; every skill that binds a`,
    "Notion tool, and every task that needs one, left out):",
    "",
    "| Arm | Context tokens per task (median / p90) | Reduction vs all-upfront (median / p90) |",
    "|---|---|---|",
  );
  for (const arm of ARMS) {
    const s = noNotionSummary[arm] as ReturnType<typeof summarize>[Arm];
    lines.push(
      `| ${arm} | ${s.tokens_per_task.median.toLocaleString("en-US")} / ${s.tokens_per_task.p90.toLocaleString("en-US")} | ${s.reduction_vs_upfront.median}x / ${s.reduction_vs_upfront.p90}x |`,
    );
  }
  lines.push("");
}

const est = headline.estimate as { full: number; noNotion: number };
const o200k = headline["tiktoken:o200k_base"] as { full: number; noNotion: number };
mkdirSync(join(outDir, "results"), { recursive: true });
writeFileSync(join(outDir, "results", `${date}-offline.json`), `${JSON.stringify({ date, ...out }, null, 2)}\n`);
writeFileSync(
  join(outDir, "RESULTS.md"),
  [
    "# Benchmark results (offline arm)",
    "",
    `Generated by \`bench/run.ts\` on ${date}. Do not edit. Raw data: \`${outRel}/results/${date}-offline.json\`.`,
    "",
    `Summary: on this corpus, \`bound\` (each skill's tools bound only when it loads) needs ${o200k.full}x fewer Context`,
    `tokens per task than \`all-upfront\` at the median, counted with the o200k tokenizer (${est.full}x with the built-in`,
    `estimator; ${o200k.noNotion}x without the Notion server). This is an offline token count over scripted ground-truth`,
    "trajectories: no model was called, and it is neither a bill nor a quality result. The baseline, `all-upfront`, puts",
    "every tool schema and every skill's instructions in the system prompt on every model call, as a host with no",
    "progressive disclosure does. Comparable approaches are not measured here: Anthropic's tool search tool with",
    "`defer_loading` also keeps tool definitions out of context until they are needed, so it targets the same schema",
    "tokens without skills, and Anthropic Agent Skills load skill instructions on demand; neither is measured here.",
    "Context's own `deferred` exposure uses `defer_loading`.",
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
    "all-upfront baseline. Each counter section ends with the same measurement without the Notion server, and the",
    "catalog-size curve shows how the ratio depends on which tools are in scope.",
    "",
    ...lines,
  ].join("\n"),
);
console.log(lines.join("\n"));
