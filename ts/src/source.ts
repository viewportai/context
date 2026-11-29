import { ContextError } from "./errors.js";
import type { Skill, SkillInit } from "./skill.js";

/** A SKILL.md read from somewhere, not yet parsed. */
export interface RawSkill {
  readonly kind: "raw";
  readonly text: string;
  readonly file: string;
  readonly dirName: string;
  readonly sidecar?: { text: string; file: string };
  readonly resources: readonly string[];
}

/**
 * Where skills come from. Implement this for a database, a package or a remote store.
 *
 *     const fromDb: SkillSource = { label: "db", read: async () => (await db.skills()).map((row) => ({ name: row.name, description: row.desc })) };
 */
export interface SkillSource {
  readonly label: string;
  read(): Promise<ReadonlyArray<RawSkill | Skill | SkillInit>>;
  /** Read a resource file of a skill. `path` is one of `skill.resources`, already validated. */
  readResource?(skill: Skill, path: string): Promise<string>;
  /**
   * A skill from this source whose name an earlier source already defined is skipped with a warning
   * (`context.skill_shadowed`) instead of failing the load. Used for discovered cross-client folders.
   */
  readonly shadowable?: boolean;
}

/**
 * Skills defined in code.
 *
 *     loadSkills([fromDir("skills"), inline([defineSkill({ name: "voice", description: "Tone." })])]);
 */
export function inline(skills: ReadonlyArray<Skill | SkillInit>, label = "inline"): SkillSource {
  return { label, read: async () => skills };
}

/** Options for `fromDir`. */
export interface DirOptions {
  /** Scan nested folders for SKILL.md (bounded: depth 6, 2,000 directories). Default: direct children only. */
  recursive?: boolean;
  /** See `SkillSource.shadowable`. */
  shadowable?: boolean;
  /** Return no skills instead of failing when the directory does not exist. */
  optional?: boolean;
}

/** Deepest directory level scanned (agentskills.io client guide). */
export const MAX_DEPTH = 6;
/** Most directories scanned under one root. */
export const MAX_DIRS = 2000;
/** Most resources listed per skill. */
export const MAX_RESOURCES = 1000;
/** Largest SKILL.md, and largest resource file read. */
export const MAX_FILE_BYTES = 1024 * 1024;

/**
 * Skills from a directory on disk: `<root>/<name>/SKILL.md`, plus optional `agents/viewport.yaml` and resources.
 * Node only (node:fs is imported lazily, so the main entry stays edge safe). Hidden entries and `node_modules` are
 * skipped. Symlinked directories are not followed; a symlinked SKILL.md or resource is used only when its target is
 * inside the root (SKILL.md) or the skill directory (resources).
 *
 *     const skills = await loadSkills([fromDir("skills"), fromDir("vendor/skills", { recursive: true })]);
 */
export function fromDir(root: string, options: DirOptions = {}): SkillSource {
  return {
    label: root,
    ...(options.shadowable && { shadowable: true }),
    async read() {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      let realRoot: string;
      try {
        realRoot = await fs.realpath(root);
      } catch (err) {
        if (options.optional) return [];
        throw new ContextError("context.source_missing", `Skills directory "${root}" does not exist.`, { cause: err });
      }
      const found: RawSkill[] = [];
      let dirs = 0;
      const visit = async (dir: string, depth: number): Promise<void> => {
        if (++dirs > MAX_DIRS) {
          throw new ContextError("context.source_too_large", `More than ${MAX_DIRS} directories under "${root}".`);
        }
        const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
        if (dir === realRoot && entries.some((e) => e.name === "SKILL.md")) {
          throw new ContextError(
            "context.source_is_skill",
            `"${root}" is a skill folder (it has a SKILL.md). Point at the folder that contains your skill folders.`,
          );
        }
        if (dir !== realRoot && entries.some((e) => e.name === "SKILL.md" && (e.isFile() || e.isSymbolicLink()))) {
          found.push(await readSkillDir(fs, path, realRoot, dir));
          return; // a skill directory's subfolders are its resources
        }
        if ((dir !== realRoot && !options.recursive) || depth >= MAX_DEPTH) return;
        for (const e of entries) {
          if (e.name.startsWith(".") || e.name === "node_modules") continue;
          if (e.isDirectory()) await visit(path.join(dir, e.name), depth + 1);
        }
      };
      await visit(realRoot, 0);
      return found;
    },
    async readResource(skill, rel) {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      if (!skill.location)
        throw new ContextError("context.resource_unavailable", `Skill "${skill.name}" has no directory.`);
      const dir = await fs.realpath(path.dirname(skill.location));
      const real = await fs.realpath(path.resolve(dir, rel));
      if (!inside(path, dir, real)) {
        throw new ContextError(
          "context.resource_outside_skill",
          `Resource "${rel}" resolves outside skill "${skill.name}".`,
        );
      }
      const stat = await fs.stat(real);
      if (!stat.isFile()) throw new ContextError("context.resource_unavailable", `Resource "${rel}" is not a file.`);
      if (stat.size > MAX_FILE_BYTES) {
        throw new ContextError("context.resource_too_large", `Resource "${rel}" is larger than 1 MiB.`);
      }
      try {
        return new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(real));
      } catch (err) {
        throw new ContextError("context.resource_not_text", `Resource "${rel}" is not UTF-8 text.`, { cause: err });
      }
    },
  };
}

type Fs = typeof import("node:fs/promises");
type Path = typeof import("node:path");

function inside(path: Path, dir: string, target: string): boolean {
  return target.startsWith(dir + path.sep);
}

/**
 * Read a skill file confined to `within`: the real path must stay inside it, it must be a regular file (a FIFO or
 * device would block the load), and at most 1 MiB. Undefined when it does not exist and `optional` is set.
 */
async function readConfined(
  fs: Fs,
  path: Path,
  within: string,
  file: string,
  optional: boolean,
): Promise<string | undefined> {
  const real = await fs.realpath(file).catch((err: NodeJS.ErrnoException) => {
    if (optional && err.code === "ENOENT") return undefined;
    throw err;
  });
  if (real === undefined) return undefined;
  if (!inside(path, within, real)) {
    throw new ContextError(
      "context.symlink_outside_root",
      `${file} is a symlink outside "${within}". Refusing to load it.`,
    );
  }
  const stat = await fs.stat(real);
  if (!stat.isFile()) throw new ContextError("context.skill_not_a_file", `${file} is not a regular file.`);
  if (stat.size > MAX_FILE_BYTES) throw new ContextError("context.skill_too_large", `${file} is larger than 1 MiB.`);
  return fs.readFile(real, "utf8");
}

async function readSkillDir(fs: Fs, path: Path, realRoot: string, dir: string): Promise<RawSkill> {
  const file = path.join(dir, "SKILL.md");
  const text = (await readConfined(fs, path, realRoot, file, false)) as string;
  const sidecarFile = path.join(dir, "agents", "viewport.yaml");
  // The sidecar must stay inside its own skill directory, not merely inside the source root.
  const sidecarText = await readConfined(fs, path, await fs.realpath(dir), sidecarFile, true);
  const resources: string[] = [];
  const walk = async (d: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return;
    const entries = (await fs.readdir(d, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      // Dot files and node_modules are never resources (as in skill discovery).
      if (e.name.startsWith(".") || e.name === "node_modules" || resources.length >= MAX_RESOURCES) continue;
      const full = path.join(d, e.name);
      const rel = path.relative(dir, full).split(path.sep).join("/");
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (rel === "SKILL.md" || rel === "agents/viewport.yaml") continue;
      else if (e.isFile()) resources.push(rel);
      else if (e.isSymbolicLink()) {
        // Listed only when it points at a regular file inside the skill directory.
        const target = await fs.realpath(full).catch(() => undefined);
        const realDir = await fs.realpath(dir);
        if (target && inside(path, realDir, target) && (await fs.stat(target)).isFile()) resources.push(rel);
      }
    }
  };
  await walk(dir, 0);
  return {
    kind: "raw",
    text,
    file,
    dirName: path.basename(dir),
    ...(sidecarText !== undefined && { sidecar: { text: sidecarText, file: sidecarFile } }),
    resources: resources.sort(),
  };
}
