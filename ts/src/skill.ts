import { jcsDigest, loadYaml, type SpecIssue, type YamlDocument } from "./core.js";
import { normalizeText, trimAscii } from "./text.js";
import { issuesOf, offsetSource, validateDocument } from "./validate.js";

/** How a skill enters a session. */
export type Loading = "always" | "model" | "router" | "trigger" | "manual";

/**
 * A condition that loads a skill: a core Matcher on the user input, or a successful call to a tool (it returned and
 * did not throw), optionally only when its return value matches `result` (a core Matcher).
 */
export type Trigger = { readonly input: unknown } | { readonly tool_called: string; readonly result?: unknown };

/**
 * One unit of capability. An immutable value; `hash` pins its content.
 * Wire keys are snake_case, so `allowed_tools` here is `allowed-tools` in SKILL.md.
 */
export interface Skill {
  readonly name: string;
  readonly description: string;
  /** The SKILL.md body, normalized (LF, no trailing spaces, no leading or trailing blank lines). */
  readonly instructions: string;
  readonly tools: readonly string[];
  readonly requires: readonly string[];
  readonly loading: Loading;
  readonly triggers: readonly Trigger[];
  /** 0-100. Default 50, or 90 for `loading: always`. Orders eviction and catalog degradation. */
  readonly priority: number;
  readonly budget?: number;
  readonly version?: string;
  readonly license?: string;
  readonly compatibility?: string;
  readonly metadata: Readonly<Record<string, string>>;
  readonly allowed_tools?: string;
  /** Files under the skill directory other than SKILL.md and agents/viewport.yaml, relative, sorted. */
  readonly resources: readonly string[];
  /** The subset of `resources` under scripts/. Listed, never executed. */
  readonly scripts: readonly string[];
  /** Path of SKILL.md when loaded from disk. */
  readonly location?: string;
  /** Keys from other clients (Claude Code) that were accepted and preserved, by client. */
  readonly extensions: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Top-level keys written in the SKILL.md frontmatter, in file order (for `lint --portable`). Not hashed. */
  readonly frontmatter_keys: readonly string[];
  /** `sha256:` digest of the content (everything except location, extensions, scripts and frontmatter_keys). */
  readonly hash: string;
}

/** The fields a caller supplies to define a skill in code. */
export interface SkillInit {
  name: string;
  description: string;
  instructions?: string;
  tools?: readonly string[];
  requires?: readonly string[];
  loading?: Loading;
  triggers?: readonly Trigger[];
  priority?: number;
  budget?: number;
  version?: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, string>;
  allowed_tools?: string;
  resources?: readonly string[];
  location?: string;
  extensions?: Record<string, Record<string, unknown>>;
  frontmatter_keys?: readonly string[];
}

/** Priority of a skill that does not set one. */
export const DEFAULT_PRIORITY = 50;
/** Priority of a `loading: always` skill that does not set one. */
export const ALWAYS_PRIORITY = 90;

/** The six Agent Skills frontmatter fields (agentskills.io/specification). */
export const SPEC_KEYS = ["name", "description", "license", "compatibility", "metadata", "allowed-tools"] as const;

/** Viewport's additions to the Agent Skills frontmatter. They may also live in agents/viewport.yaml. */
export const VIEWPORT_KEYS = ["tools", "requires", "loading", "triggers", "priority", "budget", "version"] as const;

/** Frontmatter keys documented by Claude Code (code.claude.com/docs/en/skills, 2026-11-25). Accepted, preserved. */
export const CLAUDE_CODE_KEYS = [
  "when_to_use",
  "argument-hint",
  "arguments",
  "disable-model-invocation",
  "user-invocable",
  "disallowed-tools",
  "model",
  "effort",
  "context",
  "agent",
  "background",
  "hooks",
  "paths",
  "shell",
] as const;

/**
 * Define a skill in code. Validates like a SKILL.md file (throws `SpecError`) and computes the content hash.
 *
 *     const refunds = defineSkill({ name: "refunds", description: "Refund orders.", tools: ["issue_refund"] });
 */
export function defineSkill(init: SkillInit): Skill {
  const doc: Record<string, unknown> = { name: init.name, description: init.description };
  for (const key of VIEWPORT_KEYS) if (init[key] !== undefined) doc[key] = init[key];
  if (init.license !== undefined) doc.license = init.license;
  if (init.compatibility !== undefined) doc.compatibility = init.compatibility;
  if (init.metadata !== undefined) doc.metadata = init.metadata;
  if (init.allowed_tools !== undefined) doc["allowed-tools"] = init.allowed_tools;
  validateDocument("context/skill/v1", doc, { file: init.location ?? `skill "${init.name}"` });
  return makeSkill(init);
}

function makeSkill(init: SkillInit): Skill {
  const resources = [...(init.resources ?? [])].sort();
  const loading = init.loading ?? "model";
  const body: Omit<Skill, "hash"> = {
    name: init.name,
    description: trimAscii(init.description),
    instructions: normalizeText(init.instructions ?? ""),
    tools: [...(init.tools ?? [])],
    requires: [...(init.requires ?? [])],
    loading,
    triggers: [...(init.triggers ?? [])],
    priority: init.priority ?? (loading === "always" ? ALWAYS_PRIORITY : DEFAULT_PRIORITY),
    metadata: { ...(init.metadata ?? {}) },
    resources,
    scripts: resources.filter((r) => r.startsWith("scripts/")),
    extensions: { ...(init.extensions ?? {}) },
    frontmatter_keys: [...(init.frontmatter_keys ?? [])],
    ...(init.budget !== undefined && { budget: init.budget }),
    ...(init.version !== undefined && { version: init.version }),
    ...(init.license !== undefined && { license: init.license }),
    ...(init.compatibility !== undefined && { compatibility: init.compatibility }),
    ...(init.allowed_tools !== undefined && { allowed_tools: init.allowed_tools }),
    ...(init.location !== undefined && { location: init.location }),
  };
  return Object.freeze({ ...body, hash: skillHash(body) });
}

/**
 * The content hash: `jcsDigest` (RFC 8785) of every field except `location`, `extensions`, `scripts` (derived from
 * resources) and `frontmatter_keys`, so the same skill moved between folders, or between frontmatter and sidecar,
 * keeps its hash and its cached prompt prefix.
 */
export function skillHash(s: Omit<Skill, "hash">): string {
  const { location: _l, extensions: _e, scripts: _s, frontmatter_keys: _f, ...content } = s;
  return jcsDigest(content);
}

/** Options for `parseSkill`. */
export interface ParseOptions {
  /** Path of SKILL.md, used in issues and `location`. */
  file?: string;
  /** Directory name the skill lives in; `name` must equal it. */
  dirName?: string;
  /** Text of agents/viewport.yaml, if present. */
  sidecar?: { text: string; file?: string };
  resources?: readonly string[];
  /**
   * Strict (default) collects every problem as an issue. Lenient (`false`) follows the agentskills.io client guide
   * for third-party folders: a skill without a usable name or description, or with unreadable YAML, is skipped with a
   * warning; any other problem is a warning and the offending key is ignored.
   */
  strict?: boolean;
}

/** The outcome of `parseSkill`. `skill` is set when there are no issues. */
export interface ParseResult {
  skill?: Skill;
  issues: SpecIssue[];
  warnings: SpecIssue[];
}

/** `---` line, YAML (possibly empty), `---` line. A UTF-8 BOM before the first `---` is allowed. */
const FRONTMATTER = /^﻿?---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n|$)/;

/**
 * Parse one SKILL.md (plus its optional sidecar). Never throws for content problems: returns issues, so the
 * registry can report every broken skill in one SpecError. Issue lines are 1-based lines of SKILL.md.
 *
 *     const { skill, issues } = parseSkill(text, { file: "skills/refunds/SKILL.md", dirName: "refunds" });
 */
export function parseSkill(text: string, options: ParseOptions = {}): ParseResult {
  const file = options.file;
  const strict = options.strict ?? true;
  const issues: SpecIssue[] = [];
  const warnings: SpecIssue[] = [];
  const at = (path: string, code: string, message: string, line?: number, f: string | undefined = file): SpecIssue => ({
    path,
    code,
    message,
    ...(f !== undefined && { file: f }),
    ...(line !== undefined && { line }),
  });
  /** Lenient mode: anything fatal skips the skill with warnings instead of failing the load. */
  const skip = (): ParseResult => (strict ? { issues, warnings } : { issues: [], warnings: [...warnings, ...issues] });

  const m = FRONTMATTER.exec(text);
  if (!m) {
    issues.push(
      at("", "context.frontmatter_missing", "SKILL.md must start with YAML frontmatter between --- lines.", 1),
    );
    return skip();
  }
  const body = text.slice(m[0].length);

  const guard = yamlGuard(m[1] ?? "", "Frontmatter");
  if (guard) {
    issues.push(at("", guard.code, guard.message, 2));
    return skip();
  }
  let doc: YamlDocument;
  try {
    doc = loadYaml(m[1] ?? "", file === undefined ? {} : { file });
  } catch (err) {
    const fromYaml = (err as { issues?: SpecIssue[] }).issues;
    if (!fromYaml) throw err;
    // core's loadYaml reports lines within the frontmatter; +1 maps them to SKILL.md (the opening --- line).
    for (const i of fromYaml) issues.push({ ...i, ...(i.line !== undefined && { line: i.line + 1 }) });
    return skip();
  }
  const deep = tooDeep(doc.value);
  if (deep) {
    // +1: frontmatter lines start after the opening --- line of SKILL.md.
    const line = (doc.locate(deep, "value")?.line ?? 1) + 1;
    issues.push(at("", "context.yaml_too_deep", `Frontmatter nests deeper than ${MAX_YAML_DEPTH} levels.`, line));
    return skip();
  }
  const fm = doc.value;
  if (fm === null || typeof fm !== "object" || Array.isArray(fm)) {
    issues.push(at("", "context.frontmatter_invalid", "Frontmatter must be a YAML mapping.", 2));
    return skip();
  }
  const front = { ...(fm as Record<string, unknown>) };
  const frontmatterKeys = Object.keys(front);
  const source = offsetSource(doc, 1);
  const lineOf = (key: string): number | undefined => source.locate([key], "key")?.line;

  // Keys from Claude Code: accepted and preserved; disable-model-invocation maps to loading: manual.
  const claude: Record<string, unknown> = {};
  for (const key of CLAUDE_CODE_KEYS) {
    if (key in front) {
      claude[key] = front[key];
      delete front[key];
    }
  }

  // Sidecar fields. A key in both places is an error.
  let sidecar: Record<string, unknown> = {};
  const soft: SpecIssue[] = []; // problems lenient mode may survive by ignoring a key
  if (options.sidecar) {
    const sideFile = options.sidecar.file;
    let side: YamlDocument | undefined;
    const sideGuard = yamlGuard(options.sidecar.text, "agents/viewport.yaml");
    try {
      if (sideGuard)
        throw {
          issues: [
            {
              path: "",
              code: sideGuard.code,
              message: sideGuard.message,
              ...(sideFile !== undefined && { file: sideFile }),
            },
          ],
        };
      side = loadYaml(options.sidecar.text, sideFile === undefined ? {} : { file: sideFile });
      const deepSide = tooDeep(side.value);
      if (deepSide) {
        const line = side.locate(deepSide, "value")?.line ?? 1;
        side = undefined;
        soft.push(
          at(
            "",
            "context.yaml_too_deep",
            `agents/viewport.yaml nests deeper than ${MAX_YAML_DEPTH} levels.`,
            line,
            sideFile,
          ),
        );
      }
    } catch (err) {
      const fromYaml = (err as { issues?: SpecIssue[] }).issues;
      if (!fromYaml) throw err;
      soft.push(...fromYaml);
    }
    const v = side?.value;
    if (side && v !== null && v !== undefined) {
      if (typeof v !== "object" || Array.isArray(v)) {
        soft.push(at("", "context.sidecar_invalid", "agents/viewport.yaml must be a mapping.", 1, sideFile));
      } else {
        const sideIssues = issuesOf("context/skill-sidecar/v1", v, { source: side });
        soft.push(...sideIssues);
        const badKeys = new Set(sideIssues.map(rootKey));
        sidecar = Object.fromEntries(
          Object.entries(v as Record<string, unknown>).filter(([k]) => strict || !badKeys.has(k)),
        );
        for (const key of Object.keys(v)) {
          if (key in front) {
            soft.push(
              at(
                key,
                "context.field_conflict",
                `"${key}" is set in both the frontmatter and agents/viewport.yaml. Keep one.`,
                lineOf(key),
              ),
            );
            delete sidecar[key];
          }
        }
      }
    }
  }

  for (const i of issuesOf("context/skill/v1", front, { source })) {
    const key = rootKey(i);
    // A skill is unusable without a valid name and description; lenient mode skips it, strict mode fails.
    const fatal = key === "name" || key === "description" || i.code === "required";
    if (fatal) issues.push(i);
    else {
      soft.push(i);
      if (!strict) delete front[key];
    }
  }

  const name = front.name;
  if (typeof name === "string" && options.dirName !== undefined && name !== options.dirName) {
    soft.push(
      at(
        "name",
        "context.name_mismatch",
        `name "${name}" must equal its directory name "${options.dirName}".`,
        lineOf("name"),
      ),
    );
  }
  if (strict) issues.push(...soft);
  else warnings.push(...soft);
  if (issues.length > 0) return skip();

  const merged = { ...front, ...sidecar };
  const loading =
    (merged.loading as Loading | undefined) ?? (claude["disable-model-invocation"] === true ? "manual" : undefined);
  const init: SkillInit = {
    name: front.name as string,
    description: front.description as string,
    instructions: body,
    ...(merged.tools !== undefined && { tools: merged.tools as string[] }),
    ...(merged.requires !== undefined && { requires: merged.requires as string[] }),
    ...(loading !== undefined && { loading }),
    ...(merged.triggers !== undefined && { triggers: merged.triggers as Trigger[] }),
    ...(merged.priority !== undefined && { priority: merged.priority as number }),
    ...(merged.budget !== undefined && { budget: merged.budget as number }),
    ...(merged.version !== undefined && { version: merged.version as string }),
    ...(front.license !== undefined && { license: front.license as string }),
    ...(front.compatibility !== undefined && { compatibility: front.compatibility as string }),
    ...(front.metadata !== undefined && { metadata: front.metadata as Record<string, string> }),
    ...(front["allowed-tools"] !== undefined && { allowed_tools: front["allowed-tools"] as string }),
    ...(options.resources !== undefined && { resources: options.resources }),
    ...(file !== undefined && { location: file }),
    ...(Object.keys(claude).length > 0 && { extensions: { claude_code: claude } }),
    frontmatter_keys: frontmatterKeys,
  };
  return { skill: makeSkill(init), issues, warnings };
}

/** The top-level key an issue is about (`tools` for `tools[0]`, the missing key for `required`). */
function rootKey(i: SpecIssue): string {
  return /^[^.[]*/.exec(i.path)?.[0] ?? "";
}

/** Largest frontmatter or sidecar accepted, in UTF-16 code units (real ones are a few hundred bytes). */
export const MAX_YAML_CHARS = 65_536;
/** Deepest nesting of mappings and lists accepted (the root mapping is level 1). Real frontmatter nests a few levels. */
export const MAX_YAML_DEPTH = 64;

/** The size limit, checked before parsing (core's own caps bound the parse itself). Same rule in Python. */
function yamlGuard(text: string, what: string): { code: string; message: string } | undefined {
  if (text.length > MAX_YAML_CHARS) {
    return { code: "context.yaml_too_large", message: `${what} is larger than ${MAX_YAML_CHARS} characters.` };
  }
  return undefined;
}

/**
 * The path of the first value nested deeper than MAX_YAML_DEPTH containers (the root mapping is level 1), measured on
 * what core parsed, so brackets inside quoted values or comments are text and never count. Iterative, so the walk
 * itself cannot overflow the stack. Same rule in Python.
 */
function tooDeep(value: unknown): Array<string | number> | undefined {
  const stack: Array<{ v: unknown; path: Array<string | number>; depth: number }> = [{ v: value, path: [], depth: 0 }];
  while (stack.length > 0) {
    const { v, path, depth } = stack.pop() as (typeof stack)[number];
    if (v === null || typeof v !== "object") continue;
    if (depth + 1 > MAX_YAML_DEPTH) return path;
    const entries: Array<[string | number, unknown]> = Array.isArray(v)
      ? v.map((x, i) => [i, x])
      : Object.entries(v as Record<string, unknown>);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, x] = entries[i] as [string | number, unknown];
      stack.push({ v: x, path: [...path, k], depth: depth + 1 });
    }
  }
  return undefined;
}
