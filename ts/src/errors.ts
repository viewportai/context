import { ViewportError } from "./core.js";

/**
 * Base class for every error Context raises. `instanceof ViewportError` also holds.
 *
 *     try { session.load("typo"); } catch (e) { if (e instanceof ContextError) console.log(e.code); }
 */
export class ContextError extends ViewportError {}

/** Code asked for a skill that does not exist (code `context.skill_not_found`). A model asking gets a `not_found` value. */
export class SkillNotFound extends ContextError {
  /** The name that was asked for. */
  readonly skill: string;
  /** The closest known name, if any. */
  readonly suggestion: string | undefined;
  constructor(skill: string, suggestion?: string) {
    const hint = suggestion ? ` Did you mean "${suggestion}"?` : "";
    super("context.skill_not_found", `No skill named "${skill}".${hint}`, {
      details: { skill, ...(suggestion !== undefined && { suggestion }) },
    });
    this.skill = skill;
    this.suggestion = suggestion;
  }
}

/**
 * Raised by `prompt.throwIfOverBudget()` (code `context.budget_exceeded`) when what Context must send does not fit.
 *
 *     session.prompt(input).throwIfOverBudget();
 */
export class ContextBudgetExceeded extends ContextError {
  /** Tokens the prompt needs. */
  readonly used: number;
  /** The `input_tokens` limit, or the smallest section cap that was exceeded. */
  readonly limit: number;
  constructor(used: number, limit: number, detail: string) {
    super("context.budget_exceeded", `Context needs ${fmt(used)} tokens but the budget is ${fmt(limit)}. ${detail}`, {
      details: { used, limit },
    });
    this.used = used;
    this.limit = limit;
  }
}

/**
 * Thrown by the binding guard (code `context.tool_not_loaded`) when a tool is called while none of its skills is
 * loaded. `session.call` turns it into a refused `ToolResult`.
 */
export class ToolNotLoaded extends ContextError {
  /** The refused tool. */
  readonly tool: string;
  /** Skills that bind it and the model may load, sorted. Loading any one makes the tool callable. Empty when none
   * can: the tool cannot be used in this session. */
  readonly skills: readonly string[];
  constructor(tool: string, skills: readonly string[], options: { nextStep?: string; later?: boolean } = {}) {
    const which = skills.length === 1 ? `the ${skills[0]} skill` : `one of these skills: ${skills.join(", ")}`;
    const message =
      options.nextStep !== undefined
        ? `${tool} is not available yet: the ${options.nextStep} skill was loaded in this same step. Read its instructions, then call ${tool} in your next step.`
        : skills.length > 0
          ? `${tool} is not available. Load ${which} first.`
          : options.later
            ? `${tool} is not available right now.`
            : `${tool} cannot be used in this session.`;
    super("context.tool_not_loaded", message, { details: { tool, skills } });
    this.tool = tool;
    this.skills = skills;
  }
}

/** Integer with en-US thousands separators (`1,184`). Python: `f"{n:,}"`. */
export function fmt(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}
