import type { Tool } from "../core.js";
import { type RegistryOptions, SkillRegistry } from "../registry.js";
import { defineSkill, type SkillInit } from "../skill.js";
import type { TokenCounter } from "../tokens/counter.js";

/** A skill for `fakeSkills` and `skillsDir`, keyed by name. */
export interface FakeSkillSpec {
  description: string;
  /** SKILL.md body. `instructions` is accepted as an alias. */
  body?: string;
  instructions?: string;
  tools?: string[];
  requires?: string[];
  loading?: SkillInit["loading"];
  triggers?: SkillInit["triggers"];
  priority?: number;
  budget?: number;
}

/** Words: maximal runs of characters other than ASCII space, tab, LF, CR, FF, VT. Identical in Python. */
function words(text: string): number {
  return text.split(/[ \t\n\r\f\v]+/).filter(Boolean).length;
}

/**
 * One token per word (runs of non-whitespace, ASCII whitespace only); a tool costs the words of its name plus its
 * description. Predictable numbers for tests.
 *
 *     const skills = fakeSkills({ a: { description: "A.", body: "two words" } }, { counter: wordCounter() });
 */
export function wordCounter(): TokenCounter {
  return { name: "words", count: words, countTool: (t) => words(t.name) + words(t.description ?? "") };
}

/**
 * Every non-empty text costs `n` tokens; every tool costs `n`.
 *
 *     fakeSkills(spec, { counter: fixedCounter(10) });
 */
export function fixedCounter(n: number): TokenCounter {
  return { name: `fixed:${n}`, count: (t) => (t ? n : 0), countTool: () => n };
}

/**
 * An inline registry from a spec, without the file parser. Tools a skill names but `options.tools` lacks are faked
 * (`fakeTool`), so tests stay short.
 *
 *     const skills = fakeSkills({ refunds: { description: "Refund orders.", tools: ["issue_refund"] } });
 */
export function fakeSkills(spec: Record<string, FakeSkillSpec>, options: RegistryOptions = {}): SkillRegistry {
  const skills = Object.entries(spec).map(([name, s]) =>
    defineSkill({
      name,
      description: s.description,
      instructions: s.body ?? s.instructions ?? "",
      ...(s.tools && { tools: s.tools }),
      ...(s.requires && { requires: s.requires }),
      ...(s.loading && { loading: s.loading }),
      ...(s.triggers && { triggers: s.triggers }),
      ...(s.priority !== undefined && { priority: s.priority }),
      ...(s.budget !== undefined && { budget: s.budget }),
    }),
  );
  const given = Array.isArray(options.tools) ? (options.tools as Tool[]) : Object.values(options.tools ?? {});
  const have = new Set(given.map((t) => t.name));
  const missing = [...new Set(skills.flatMap((s) => s.tools))].filter((t) => !have.has(t)).map(fakeTool);
  return new SkillRegistry(skills, { ...options, tools: [...given, ...missing] });
}

/** A core tool that returns `{ tool, args }`. */
export function fakeTool(name: string): Tool {
  return {
    name,
    description: `Fake ${name}.`,
    input_schema: { type: "object", additionalProperties: true },
    execute: async (args: unknown) => ({ tool: name, args }),
  } as unknown as Tool;
}

const TEMP_DIRS = new Set<string>();
let cleanupRegistered = false;

/**
 * Write real SKILL.md files (plus optional sidecar and extra files) into a fresh temp directory and return its path,
 * so tests exercise the real parser. Node only. Every directory it creates is removed when the process exits.
 *
 *     const skills = await loadSkills(await skillsDir({ refunds: { description: "Refund orders.", tools: ["issue_refund"] } }), { tools });
 */
export async function skillsDir(
  spec: Record<string, FakeSkillSpec & { sidecar?: string; files?: Record<string, string> }>,
): Promise<string> {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "viewport-skills-"));
  TEMP_DIRS.add(root);
  if (!cleanupRegistered) {
    cleanupRegistered = true;
    const { rmSync } = await import("node:fs");
    process.once("exit", () => {
      for (const d of TEMP_DIRS) rmSync(d, { recursive: true, force: true });
    });
  }
  for (const [name, s] of Object.entries(spec)) {
    const dir = path.join(root, name);
    await fs.mkdir(dir, { recursive: true });
    const fm: string[] = [`name: ${name}`, `description: ${JSON.stringify(s.description)}`];
    if (s.tools) fm.push(`tools: [${s.tools.join(", ")}]`);
    if (s.requires) fm.push(`requires: [${s.requires.join(", ")}]`);
    if (s.loading) fm.push(`loading: ${s.loading}`);
    if (s.priority !== undefined) fm.push(`priority: ${s.priority}`);
    if (s.budget !== undefined) fm.push(`budget: ${s.budget}`);
    if (s.triggers) fm.push(`triggers: ${JSON.stringify(s.triggers)}`);
    await fs.writeFile(path.join(dir, "SKILL.md"), `---\n${fm.join("\n")}\n---\n${s.body ?? s.instructions ?? ""}\n`);
    if (s.sidecar !== undefined) {
      await fs.mkdir(path.join(dir, "agents"), { recursive: true });
      await fs.writeFile(path.join(dir, "agents", "viewport.yaml"), s.sidecar);
    }
    for (const [rel, text] of Object.entries(s.files ?? {})) {
      await fs.mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
      await fs.writeFile(path.join(dir, rel), text);
    }
  }
  return root;
}
