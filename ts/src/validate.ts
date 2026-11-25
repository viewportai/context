import { compileMatcher, defineValidator, SpecError, type SpecIssue, type SpecSource } from "./core.js";
import { SCHEMAS } from "./generated/schemas.js";
import * as checks from "./generated/validators.js";

export type SchemaId = keyof typeof SCHEMAS;

const validators = new Map(
  (Object.keys(SCHEMAS) as SchemaId[]).map((id) => {
    const check = (checks as unknown as Record<string, Parameters<typeof defineValidator>[0]["check"]>)[
      id.replace(/[^a-z0-9]/gi, "_")
    ];
    if (!check) throw new Error(`generated validator missing for ${id}; run node scripts/codegen.mjs`);
    return [
      id,
      defineValidator({ id, schema: SCHEMAS[id] as unknown as Record<string, unknown>, check, refine: refineTriggers }),
    ] as const;
  }),
);

export interface ValidateDocOptions {
  /** Locates issues to file, line and column (a YAML document, possibly offset). */
  source?: SpecSource | undefined;
  /** File to report when there is no source. */
  file?: string | undefined;
}

/** Every issue for a Context document, sorted. Empty means valid. */
export function issuesOf(id: SchemaId, value: unknown, options: ValidateDocOptions = {}): SpecIssue[] {
  const v = validators.get(id);
  if (!v) throw new Error(`no validator for ${id}`);
  return v.validate(value, {
    ...(options.source !== undefined && { source: options.source }),
    ...(options.file !== undefined && { file: options.file }),
  });
}

/** Validate or throw a SpecError listing every issue. */
export function validateDocument(id: SchemaId, value: unknown, options: ValidateDocOptions = {}): void {
  const issues = issuesOf(id, value, options);
  if (issues.length > 0) {
    throw new SpecError(issues, { code: "context.spec_invalid", subject: options.source?.file ?? options.file ?? id });
  }
}

/** A SpecSource whose line numbers are shifted, for YAML embedded in a larger file (SKILL.md frontmatter). */
export function offsetSource(doc: SpecSource, lines: number): SpecSource {
  return {
    ...(doc.file !== undefined && { file: doc.file }),
    locate: (path, part) => {
      const at = doc.locate(path, part);
      return at ? { line: at.line + lines, column: at.column } : undefined;
    },
  };
}

/** Trigger `input` matchers are checked by core's matcher compiler, the normative engine. */
function refineTriggers(value: unknown): SpecIssue[] {
  const triggers = (value as { triggers?: unknown }).triggers;
  if (!Array.isArray(triggers)) return [];
  const issues: SpecIssue[] = [];
  triggers.forEach((t, i) => {
    if (t === null || typeof t !== "object" || !("input" in t)) return;
    try {
      compileMatcher((t as { input: unknown }).input, { at: `triggers[${i}].input` });
    } catch (err) {
      if (err instanceof SpecError) issues.push(...err.issues);
      else throw err;
    }
  });
  return issues;
}
