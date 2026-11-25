import { ContextError } from "./errors.js";
import type { SkillRegistry } from "./registry.js";
import { ALWAYS_PRIORITY, DEFAULT_PRIORITY, type Skill } from "./skill.js";

/** Options for `exportSkills`. */
export interface ExportOptions {
  /**
   * Write Agent Skills-clean folders: SKILL.md frontmatter holds only the six spec fields, Viewport fields move to
   * `agents/viewport.yaml`, and other clients' keys (Claude Code) are left out and reported in `omitted`
   * (`disable-model-invocation: true` survives as `loading: manual`). Default false: everything in the frontmatter.
   */
  portable?: boolean;
  /** Export only these skills. Default: all. */
  only?: readonly string[];
}

/** What `exportSkills` wrote. */
export interface ExportResult {
  /** Files written, relative to the output directory, sorted. */
  readonly files: readonly string[];
  /** Frontmatter keys left out of portable copies, per skill. */
  readonly omitted: ReadonlyArray<{ readonly skill: string; readonly key: string }>;
}

/**
 * Write each skill as a folder (`<out>/<name>/SKILL.md`, optional `agents/viewport.yaml`, and its resources copied
 * from the source folder) that re-parses to the same content hash. Node only.
 *
 *     await exportSkills(skills, "dist/skills", { portable: true }); // ready for claude.ai or /v1/skills uploads
 */
export async function exportSkills(
  registry: SkillRegistry,
  out: string,
  options: ExportOptions = {},
): Promise<ExportResult> {
  const fs = await import("node:fs/promises");
  const path = await import("node:path");
  const files: string[] = [];
  const omitted: Array<{ skill: string; key: string }> = [];
  const portable = options.portable ?? false;
  for (const name of options.only ?? registry.names) {
    const s = registry.get(name);
    const dir = path.join(out, s.name);
    await fs.mkdir(dir, { recursive: true });
    const front = specFields(s);
    const viewport = viewportFields(s);
    const claude = { ...(s.extensions.claude_code ?? {}) };
    if (portable) {
      for (const key of Object.keys(claude)) omitted.push({ skill: s.name, key });
    } else {
      Object.assign(front, viewport, claude);
    }
    await fs.writeFile(
      path.join(dir, "SKILL.md"),
      `---\n${yamlLines(front)}---\n${s.instructions ? `${s.instructions}\n` : ""}`,
    );
    files.push(`${s.name}/SKILL.md`);
    if (portable && Object.keys(viewport).length > 0) {
      await fs.mkdir(path.join(dir, "agents"), { recursive: true });
      await fs.writeFile(path.join(dir, "agents", "viewport.yaml"), yamlLines(viewport));
      files.push(`${s.name}/agents/viewport.yaml`);
    }
    if (s.resources.length > 0) {
      if (!s.location)
        throw new ContextError("context.export_failed", `Skill "${s.name}" lists resources but has no source folder.`);
      const src = await fs.realpath(path.dirname(s.location));
      for (const rel of s.resources) {
        const from = await fs.realpath(path.join(src, rel));
        if (!from.startsWith(src + path.sep)) {
          throw new ContextError(
            "context.resource_outside_skill",
            `Resource "${rel}" resolves outside skill "${s.name}".`,
          );
        }
        const to = path.join(dir, ...rel.split("/"));
        await fs.mkdir(path.dirname(to), { recursive: true });
        await fs.copyFile(from, to);
        files.push(`${s.name}/${rel}`);
      }
    }
  }
  return { files: files.sort(), omitted };
}

/** The Agent Skills fields, in spec order. */
function specFields(s: Skill): Record<string, unknown> {
  return {
    name: s.name,
    description: s.description,
    ...(s.license !== undefined && { license: s.license }),
    ...(s.compatibility !== undefined && { compatibility: s.compatibility }),
    ...(Object.keys(s.metadata).length > 0 && { metadata: s.metadata }),
    ...(s.allowed_tools !== undefined && { "allowed-tools": s.allowed_tools }),
  };
}

/** Viewport fields that differ from their defaults. */
function viewportFields(s: Skill): Record<string, unknown> {
  const defaultPriority = s.loading === "always" ? ALWAYS_PRIORITY : DEFAULT_PRIORITY;
  return {
    ...(s.tools.length > 0 && { tools: s.tools }),
    ...(s.requires.length > 0 && { requires: s.requires }),
    ...(s.loading !== "model" && { loading: s.loading }),
    ...(s.triggers.length > 0 && { triggers: s.triggers }),
    ...(s.priority !== defaultPriority && { priority: s.priority }),
    ...(s.budget !== undefined && { budget: s.budget }),
    ...(s.version !== undefined && { version: s.version }),
  };
}

/** One `key: <JSON>` line per field. JSON is valid YAML 1.2 flow syntax, so values round-trip exactly. */
function yamlLines(fields: Record<string, unknown>): string {
  return Object.entries(fields)
    .map(([k, v]) => `${k}: ${JSON.stringify(v)}\n`)
    .join("");
}
