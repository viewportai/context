import type { Skill } from "./skill.js";
import { firstSentence } from "./text.js";

/** How much of a catalog entry is shown. Entries degrade under budget pressure: full, then sentence, then name. */
export type CatalogLevel = "full" | "sentence" | "name";

/**
 * One catalog line.
 *
 *     catalogEntry(refunds)          // <skill name="refunds">Issue refunds for damaged orders. Use when ...</skill>
 *     catalogEntry(refunds, "name")  // <skill name="refunds"/>
 */
export function catalogEntry(s: Skill, level: CatalogLevel = "full"): string {
  if (level === "name") return `<skill name="${s.name}"/>`;
  const d = level === "sentence" ? firstSentence(s.description) : s.description;
  return `<skill name="${s.name}">${escapeText(d)}</skill>`;
}

/** Escape `&`, `<` and `>` so a description cannot close or open tags in the system prompt. */
function escapeText(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/**
 * The catalog block, sorted by name (code unit order; names are ASCII). Same skills and levels, same bytes.
 *
 *     renderCatalog([billing, refunds]) // "<available_skills>\n<skill name=...>...</skill>\n...\n</available_skills>"
 */
export function renderCatalog(skills: readonly Skill[], levels?: ReadonlyMap<string, CatalogLevel>): string {
  const lines = [...skills]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((s) => catalogEntry(s, levels?.get(s.name) ?? "full"));
  return `<available_skills>\n${lines.join("\n")}\n</available_skills>`;
}

/** @internal The sentence after the catalog that tells the model how to use it. */
export function catalogUsage(toolName: string): string {
  return `When a task matches a skill, call ${toolName} with its name before acting. Its instructions and tools arrive in the result.`;
}

/** @internal The catalog section in search mode. */
export function searchUsage(count: number, toolName: string): string {
  return `${count} skills are available. Call search_skills to find the right one, then ${toolName} to load it before acting.`;
}
