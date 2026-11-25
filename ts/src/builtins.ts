import type { LoadStatus } from "./events.js";
import type { Skill } from "./skill.js";

/** Name of the search tool used in search mode (more loadable skills than `catalogLimit`). */
export const SEARCH_TOOL = "search_skills";
/** Name of the resource tool enabled with `resources: true`. */
export const RESOURCE_TOOL = "read_skill_resource";

/**
 * The outcome of loading a skill (`context/load-result/v1`). Provider neutral; renderers turn it into provider
 * blocks. `tokens` is exactly what the load added to the budget: each newly loaded skill's content as placed (the
 * `<skill_content>` block for model loads, the `<skill>` section for session-tier loads) plus the schemas of tools it
 * newly made visible (zero under `expose: "allowed"`, where every tool is always declared).
 */
export interface LoadResult {
  readonly status: LoadStatus;
  readonly skill: string;
  readonly tokens: number;
  /** Tools this load made visible, in binding order. */
  readonly tools: readonly string[];
  /** Dependencies loaded first, in dependency order. */
  readonly also_loaded: readonly string[];
  /** Skills unloaded to make room (`onOverBudget: "evict"`), in eviction order. */
  readonly evicted: readonly string[];
  /** A model-readable explanation when status is not `loaded`. */
  readonly message: string | null;
}

/** A built-in tool definition (wire shape). */
export interface BuiltinSchema {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Record<string, unknown>;
}

/** @internal The load_skill definition. `names` is the enum (sorted), or undefined in search mode. */
export function loadSkillSchema(
  toolName: string,
  names: readonly string[] | undefined,
  catalog?: string,
): BuiltinSchema {
  const where = catalog
    ? `\n\n${catalog}`
    : names
      ? " Available skills are listed in <available_skills>."
      : ` Use ${SEARCH_TOOL} to find skills.`;
  return {
    name: toolName,
    description: `Load a skill to get its instructions and tools.${where}`,
    input_schema: {
      type: "object",
      properties: {
        name: names ? { type: "string", enum: [...names] } : { type: "string", description: "The skill name." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  };
}

/** @internal The search_skills definition. */
export function searchSkillsSchema(toolName: string): BuiltinSchema {
  return {
    name: SEARCH_TOOL,
    description: `Search the available skills by keywords. Returns matching skill names and descriptions; load one with ${toolName}.`,
    input_schema: {
      type: "object",
      properties: { query: { type: "string", description: "What you need to do, in a few words." } },
      required: ["query"],
      additionalProperties: false,
    },
  };
}

/** @internal The read_skill_resource definition. */
export function readResourceSchema(): BuiltinSchema {
  return {
    name: RESOURCE_TOOL,
    description: "Read a file listed in a loaded skill's <skill_resources>.",
    input_schema: {
      type: "object",
      properties: {
        skill: { type: "string", description: "The loaded skill that lists the file." },
        path: { type: "string", description: "The path exactly as listed." },
      },
      required: ["skill", "path"],
      additionalProperties: false,
    },
  };
}

const BLOCKS = new WeakMap<Skill, string>();
const SECTIONS = new WeakMap<Skill, string>();

/**
 * What a model receives for one skill it loads (agentskills.io client guide wrapping). A pure function of the
 * skill, so the budget counts exactly this per skill, and replays count the same:
 *
 *     <skill_content name="refunds">
 *     ...instructions...
 *
 *     <skill_resources>
 *     references/policy.md
 *     </skill_resources>
 *     </skill_content>
 *
 * The resources part is present only when the skill has resources; with empty instructions the block is the two
 * tags (and resources) only.
 */
export function skillBlock(s: Skill): string {
  let text = BLOCKS.get(s);
  if (text === undefined) {
    const parts = [s.instructions];
    if (s.resources.length > 0) parts.push(`<skill_resources>\n${s.resources.join("\n")}\n</skill_resources>`);
    const inner = parts.filter(Boolean).join("\n\n");
    text = `<skill_content name="${s.name}">\n${inner ? `${inner}\n` : ""}</skill_content>`;
    BLOCKS.set(s, text);
  }
  return text;
}

/** The system-prompt section of a skill loaded outside the transcript (always, router, trigger, manual). */
export function skillSection(s: Skill): string {
  let text = SECTIONS.get(s);
  if (text === undefined) {
    text = `<skill name="${s.name}">\n${s.instructions ? `${s.instructions}\n` : ""}</skill>`;
    SECTIONS.set(s, text);
  }
  return text;
}

/**
 * @internal The full load_skill result text: each newly loaded skill's block (dependencies first), then status
 * lines. Only the blocks are budgeted per skill; the status lines are conversation text like any tool result.
 */
export function loadResultText(result: LoadResult, loaded: readonly Skill[]): string {
  if (result.status !== "loaded") return result.message ?? result.status;
  const parts = loaded.map(skillBlock);
  if (result.tools.length > 0) parts.push(`Tools now available: ${result.tools.join(", ")}.`);
  if (result.evicted.length > 0) parts.push(`Unloaded to stay within budget: ${result.evicted.join(", ")}.`);
  return parts.join("\n\n");
}
