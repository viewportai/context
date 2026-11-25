import type { SpecIssue } from "./core.js";
import type { SkillRegistry } from "./registry.js";
import { SPEC_KEYS } from "./skill.js";

/** A problem `lint` found. `error` fails `viewport-context lint`; `warning` is reported only. */
export interface LintIssue extends SpecIssue {
  readonly severity: "error" | "warning";
  /** The skill the issue is about, if any. */
  readonly skill?: string;
}

/** Options for `skills.lint()`. */
export interface LintOptions {
  /** Also flag frontmatter keys a strict Agent Skills consumer (claude.ai upload, skills-ref) rejects. */
  portable?: boolean;
}

/** Instruction length the Agent Skills spec recommends staying under (tokens and lines). */
export const RECOMMENDED_MAX_TOKENS = 5000;
export const RECOMMENDED_MAX_LINES = 500;

/**
 * Text that renders differently on every request breaks the cached prefix. Flags `{{ now }}`, `{{date}}`,
 * `${uuid}` and the like (RE2-compatible: no lookaround).
 */
const NONDETERMINISTIC = /(\{\{\s*|\$\{\s*)(now|date|today|time|timestamp|uuid|random)\b/i;

/** @internal Implementation of `SkillRegistry.lint`. Sorted by file, skill, path, code. */
export function lintRegistry(registry: SkillRegistry, options: LintOptions = {}): LintIssue[] {
  const out: LintIssue[] = registry.warnings.map((w) => ({ ...w, severity: "warning" as const }));
  const counter = registry.options.counter;
  const base = registry.options.instructions;
  if (NONDETERMINISTIC.test(base)) {
    out.push({
      severity: "warning",
      path: "instructions",
      code: "context.nondeterministic",
      message:
        "Base instructions reference a time, date or random id. Pass per-request values as a turn section (extra).",
    });
  }
  for (const s of registry) {
    const at = (path: string, code: string, message: string, severity: LintIssue["severity"] = "warning") =>
      out.push({ severity, skill: s.name, path, code, message, ...(s.location !== undefined && { file: s.location }) });
    if (NONDETERMINISTIC.test(s.instructions) || NONDETERMINISTIC.test(s.description)) {
      at(
        "instructions",
        "context.nondeterministic",
        `Skill "${s.name}" references a time, date or random id, which breaks prompt caching. Pass it as a turn section.`,
      );
    }
    const tokens = counter.count(s.instructions);
    if (tokens > RECOMMENDED_MAX_TOKENS) {
      at(
        "instructions",
        "context.skill_long",
        `Skill "${s.name}" instructions are ${tokens} tokens (${counter.name}); the Agent Skills spec recommends under ${RECOMMENDED_MAX_TOKENS}. Move detail into resources.`,
      );
    }
    const lines = s.instructions === "" ? 0 : s.instructions.split("\n").length;
    if (lines > RECOMMENDED_MAX_LINES) {
      at(
        "instructions",
        "context.skill_long",
        `Skill "${s.name}" instructions are ${lines} lines; the Agent Skills spec recommends under ${RECOMMENDED_MAX_LINES}.`,
      );
    }
    if (s.loading !== "manual") {
      const manual = registry.closure(s.name).filter((n) => n !== s.name && registry.get(n).loading === "manual");
      if (manual.length > 0 && s.loading !== "always") {
        at(
          "requires",
          "context.requires_manual",
          `Skill "${s.name}" requires manual skill${manual.length > 1 ? "s" : ""} ${manual.join(", ")}, so the model can never load it.`,
        );
      }
    }
    if (options.portable) {
      for (const key of s.frontmatter_keys) {
        if (!(SPEC_KEYS as readonly string[]).includes(key)) {
          at(
            key,
            "context.not_portable",
            `"${key}" is not an Agent Skills field; strict consumers (claude.ai uploads, skills-ref) reject it. Run viewport-context export --portable.`,
            "error",
          );
        }
      }
    }
  }
  const key = (i: LintIssue) => [i.file ?? "", i.skill ?? "", i.path, i.code].join("\u0000");
  return out.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}
