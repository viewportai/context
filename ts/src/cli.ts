#!/usr/bin/env node
/**
 * `viewport-context`: lint, inspect, render and export skill folders. No framework dependency; `main(argv, io)` is
 * the whole CLI, so it is tested in-process.
 *
 *     viewport-context lint skills --portable
 *     viewport-context inspect skills --counter tiktoken:o200k_base
 *     viewport-context prompt skills --load refunds --input "My order arrived damaged." --render anthropic
 *     viewport-context export skills --portable --out dist/skills
 */
import { envConfig, loadConfig } from "./config.js";
import { SpecError, type SpecIssue, stableJson, type Tool } from "./core.js";
import { exportSkills } from "./export.js";
import type { LintIssue } from "./lint.js";
import { type LoadOptions, loadSkills, type SkillRegistry } from "./registry.js";
import { parseSkill } from "./skill.js";
import { fromDir, type RawSkill, type SkillSource } from "./source.js";

/** Where the CLI writes, and the environment it runs in. */
export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  /** Working directory. Default `process.cwd()`. */
  cwd?: string;
  /** Environment. Default `process.env`. */
  env?: Readonly<Record<string, string | undefined>>;
}

const USAGE = `Usage: viewport-context <command> [dir] [options]

Commands:
  lint [dir] [--portable] [--json]           Validate skills; --portable flags keys strict Agent Skills consumers reject
  inspect [dir] [--counter name]             Catalog and per-skill token table
  prompt [dir] [--load name]... [--input text] [--render anthropic|openai|gemini|generic] [--budget n] [--expose mode]
                                             Print the request a session would send
  export [dir] --out dir [--portable]        Write Agent Skills-clean copies

dir defaults to the skills directories from viewport.config.* or VIEWPORT_CONTEXT_SKILLS, else ./skills.
Tools are not available to the CLI: skills' tools are stubbed, so tool token counts are approximate.
`;

interface Args {
  readonly command: string | undefined;
  readonly positional: readonly string[];
  readonly flags: ReadonlyMap<string, readonly string[]>;
}

const BOOLEAN_FLAGS = new Set(["portable", "json", "help"]);

/** @internal Parse `cmd pos --flag value --flag=value --bool`. */
export function parseArgs(argv: readonly string[]): Args {
  const positional: string[] = [];
  const flags = new Map<string, string[]>();
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (a === "-h") {
      flags.set("help", ["true"]);
      continue;
    }
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    let value: string;
    if (eq >= 0) value = a.slice(eq + 1);
    else if (BOOLEAN_FLAGS.has(name)) value = "true";
    else {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) throw new UsageError(`--${name} needs a value.`);
      value = next;
      i++;
    }
    flags.set(name, [...(flags.get(name) ?? []), value]);
  }
  return { command: positional[0], positional: positional.slice(1), flags };
}

class UsageError extends Error {}

/**
 * Run the CLI. Returns the exit code: 0 success, 1 problems found (lint errors, invalid skills), 2 usage errors.
 *
 *     const code = await main(["lint", "skills"], { stdout: console.log, stderr: console.error });
 */
export async function main(argv: readonly string[], io: CliIo): Promise<number> {
  let args: Args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    io.stderr(`${(err as Error).message}\n\n${USAGE}`);
    return 2;
  }
  if (args.flags.has("help") || args.command === undefined || args.command === "help") {
    io.stdout(USAGE);
    return args.command === undefined && !args.flags.has("help") ? 2 : 0;
  }
  const commands: Record<string, (a: Args, io: CliIo) => Promise<number>> = {
    lint,
    inspect,
    prompt,
    export: exportCmd,
  };
  const run = commands[args.command];
  if (!run) {
    io.stderr(`Unknown command "${args.command}".\n\n${USAGE}`);
    return 2;
  }
  try {
    return await run(args, io);
  } catch (err) {
    if (err instanceof UsageError) {
      io.stderr(`${err.message}\n\n${USAGE}`);
      return 2;
    }
    if (err instanceof SpecError) {
      io.stderr(`${formatIssues(err.issues.map((i) => ({ ...i, severity: "error" as const })))}\n`);
      return 1;
    }
    io.stderr(`${(err as Error).message}\n`);
    return 1;
  }
}

function one(args: Args, name: string): string | undefined {
  return args.flags.get(name)?.at(-1);
}

/** Load the skill folders with every bound tool stubbed (the CLI has no tool implementations). */
async function load(args: Args, io: CliIo, extra: LoadOptions = {}): Promise<SkillRegistry> {
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const dirs = args.positional.length > 0 ? args.positional : await defaultDirs(cwd, env);
  const sources: SkillSource[] = [];
  const toolNames = new Set<string>();
  for (const dir of dirs) {
    const src = fromDir(resolve(cwd, dir));
    const raw = (await src.read()) as RawSkill[];
    for (const r of raw) {
      const parsed = parseSkill(r.text, {
        strict: false,
        resources: r.resources,
        ...(r.sidecar && { sidecar: r.sidecar }),
      });
      for (const t of parsed.skill?.tools ?? []) toolNames.add(t);
    }
    sources.push({
      label: src.label,
      read: async () => raw,
      ...(src.readResource && { readResource: src.readResource }),
    });
  }
  const tools = [...toolNames].sort().map(stubTool);
  return loadSkills(sources, { cwd, env, tools, ...extra });
}

async function defaultDirs(cwd: string, env: Readonly<Record<string, string | undefined>>): Promise<string[]> {
  const fromEnv = envConfig(env).skills;
  if (fromEnv) return [...fromEnv];
  const { context } = await loadConfig({ cwd });
  const skills = context.skills;
  return skills === undefined ? ["skills"] : typeof skills === "string" ? [skills] : [...skills];
}

function resolve(cwd: string, p: string): string {
  return p.startsWith("/") || /^[A-Za-z]:[\\/]/.test(p) ? p : `${cwd.replace(/[\\/]+$/, "")}/${p}`;
}

function stubTool(name: string): Tool {
  return {
    name,
    description: "",
    input_schema: { type: "object" },
    execute: async () => {
      throw new Error(`${name} is a stub in the viewport-context CLI.`);
    },
  };
}

function formatIssues(issues: readonly LintIssue[]): string {
  return issues
    .map((i) => {
      const where = [i.file, i.line, i.column].filter((x) => x !== undefined).join(":");
      return `${where ? `${where} ` : ""}${i.severity} ${i.code}${i.path ? ` ${i.path}` : ""}: ${i.message}`;
    })
    .join("\n");
}

async function lint(args: Args, io: CliIo): Promise<number> {
  let issues: LintIssue[];
  let count = 0;
  try {
    const registry = await load(args, io);
    count = registry.size;
    issues = registry.lint({ portable: one(args, "portable") === "true" });
  } catch (err) {
    if (!(err instanceof SpecError)) throw err;
    issues = err.issues.map((i: SpecIssue) => ({ ...i, severity: "error" as const }));
  }
  const errors = issues.filter((i) => i.severity === "error").length;
  if (one(args, "json") === "true") {
    io.stdout(`${stableJson({ errors, issues, skills: count, warnings: issues.length - errors }, { indent: 2 })}\n`);
  } else {
    if (issues.length > 0) io.stdout(`${formatIssues(issues)}\n`);
    io.stdout(`${count} skills, ${errors} errors, ${issues.length - errors} warnings\n`);
  }
  return errors > 0 ? 1 : 0;
}

async function inspect(args: Args, io: CliIo): Promise<number> {
  const counter = one(args, "counter");
  const registry = await load(args, io, counter === undefined ? {} : { counter });
  const c = registry.options.counter;
  const rows = [["skill", "loading", "priority", "catalog", "instructions", "tools", "binds"]];
  const totals = { catalog: 0, instructions: 0, tools: 0 };
  for (const s of registry) {
    const t = registry.tokens(s.name);
    totals.catalog += t.catalog;
    totals.instructions += t.instructions;
    totals.tools += t.tools;
    rows.push([
      s.name,
      s.loading,
      String(s.priority),
      String(t.catalog),
      String(t.instructions),
      String(t.tools),
      s.tools.join(", "),
    ]);
  }
  rows.push(["total", "", "", String(totals.catalog), String(totals.instructions), String(totals.tools), ""]);
  const widths = (rows[0] as string[]).map((_, i) => Math.max(...rows.map((r) => (r[i] as string).length)));
  const numeric = new Set([2, 3, 4, 5]);
  const lines = rows.map((r) =>
    r
      .map((cell, i) => (numeric.has(i) ? cell.padStart(widths[i] as number) : cell.padEnd(widths[i] as number)))
      .join("  ")
      .trimEnd(),
  );
  const p = registry.session().prompt();
  io.stdout(
    `${lines.join("\n")}\n\ncounter: ${c.name}; tool schemas are stubs (the CLI has no tools)\nempty session: ${String(p.budget)}\n`,
  );
  return 0;
}

async function prompt(args: Args, io: CliIo): Promise<number> {
  const budget = one(args, "budget");
  const expose = one(args, "expose");
  const extra: LoadOptions = {};
  if (budget !== undefined) {
    const n = Number(budget);
    if (!Number.isInteger(n) || n < 0) throw new UsageError("--budget must be a non-negative integer.");
    extra.budget = n;
  }
  if (expose !== undefined) {
    if (!["auto", "bound", "deferred", "allowed"].includes(expose))
      throw new UsageError("--expose must be auto, bound, deferred or allowed.");
    extra.expose = expose as LoadOptions["expose"];
  }
  const registry = await load(args, io, extra);
  const session = registry.session();
  const names = (args.flags.get("load") ?? []).flatMap((v) => v.split(",")).filter(Boolean);
  for (const n of names) {
    const r = session.load(n);
    if (r.status !== "loaded" && r.status !== "already_loaded") io.stderr(`${n}: ${r.message ?? r.status}\n`);
  }
  const p = session.prompt(one(args, "input"));
  const render = one(args, "render");
  if (render !== undefined) io.stdout(`${stableJson(p.render(render), { indent: 2 })}\n`);
  else io.stdout(`${p.explain()}\n\n${p.system}\n`);
  return p.budget.ok ? 0 : 1;
}

async function exportCmd(args: Args, io: CliIo): Promise<number> {
  const out = one(args, "out");
  if (out === undefined) throw new UsageError("export needs --out <dir>.");
  const registry = await load(args, io);
  const result = await exportSkills(registry, resolve(io.cwd ?? process.cwd(), out), {
    portable: one(args, "portable") === "true",
  });
  for (const o of result.omitted) io.stderr(`${o.skill}: left out "${o.key}" (not an Agent Skills field)\n`);
  io.stdout(`wrote ${result.files.length} files to ${out}\n`);
  return 0;
}

/* v8 ignore start: process entry point */
const entry = (globalThis as { process?: { argv?: string[] } }).process?.argv?.[1];
if (entry !== undefined && (await isEntry(entry))) {
  const code = await main(process.argv.slice(2), {
    stdout: (t) => process.stdout.write(t),
    stderr: (t) => process.stderr.write(t),
  });
  process.exitCode = code;
}
async function isEntry(argv1: string): Promise<boolean> {
  const { realpathSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  try {
    // Package managers run bins through symlinks; compare real paths.
    return realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
/* v8 ignore stop */
