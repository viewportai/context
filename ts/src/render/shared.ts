import type { Tool } from "../core.js";
import type { Prompt } from "../prompt.js";

/** A tool as JSON: what a provider sees, plus provider-specific options. */
export interface JsonTool {
  readonly name: string;
  readonly description: string;
  readonly input_schema: Record<string, unknown>;
  readonly provider_options?: Readonly<Record<string, Record<string, unknown>>>;
}

/** The serializable part of a core Tool plus its provider options. */
export function jsonTool(t: Tool): JsonTool {
  const po = (t as { provider_options?: Record<string, Record<string, unknown>> }).provider_options;
  return {
    name: t.name,
    description: t.description ?? "",
    input_schema: t.input_schema as Record<string, unknown>,
    ...(po !== undefined && { provider_options: po }),
  };
}

/** System text split at the cache tiers: static, session, turn. Empty tiers are omitted. */
export function systemTiers(p: Prompt): Array<{ tier: "static" | "session" | "turn"; text: string }> {
  const out: Array<{ tier: "static" | "session" | "turn"; text: string }> = [];
  for (const tier of ["static", "session", "turn"] as const) {
    const text = p.sections
      .filter((s) => s.tier === tier && s.text)
      .map((s) => s.text)
      .join("\n\n");
    if (text) out.push({ tier, text });
  }
  return out;
}

/**
 * Tools to declare when deferral is supported: everything callable from the cached prefix (built-ins, ambient,
 * static and session-tier skill tools) in prompt order, then every other bindable tool, deferred, sorted by name.
 * Tools the model loads through load_skill stay deferred and are surfaced in the transcript, so the declared array
 * never changes when the model loads a skill. With no eager tool, nothing can surface a deferred one, so none is
 * declared (a request whose tools are all deferred is invalid).
 */
export function deferredLayout(p: Prompt): { eager: Tool[]; deferred: Tool[] } {
  const stable = new Set(p.stableToolNames);
  const eager = p.tools.filter((t) => stable.has(t.name));
  if (eager.length === 0) return { eager, deferred: [] };
  const deferred = [...p.tools.filter((t) => !stable.has(t.name)), ...p.deferredTools].sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  return { eager, deferred };
}

/**
 * The conversation to send: the prompt's `messages` (already in the provider's shape) then `input` as the last user
 * message, built by `user`. Undefined when the prompt has neither.
 */
export function conversation(p: Prompt, user: (text: string) => unknown): unknown[] | undefined {
  if (p.messages === undefined && p.input === undefined) return undefined;
  return [...(p.messages ?? []), ...(p.input !== undefined ? [user(p.input)] : [])];
}
