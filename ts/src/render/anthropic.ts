import type { Prompt } from "../prompt.js";
import type { ToolResult } from "../session.js";
import { conversation, deferredLayout, jsonTool, systemTiers } from "./shared.js";

/** Options for `prompt.render("anthropic", options)`. */
export interface AnthropicRenderOptions {
  /** TTL of the static-tier cache marker. Default "5m". */
  cacheTtl?: "5m" | "1h";
  /** Override the session's expose mode. `auto` means `deferred` here. */
  expose?: "auto" | "bound" | "deferred" | "allowed";
  /** Place cache markers. Default true. */
  cache?: boolean;
}

/** A system text block. */
export interface AnthropicTextBlock {
  type: "text";
  text: string;
  cache_control?: { type: "ephemeral"; ttl?: "5m" | "1h" };
}

/** A tool definition, with `defer_loading` under `expose: "deferred"`. */
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  defer_loading?: true;
  [key: string]: unknown;
}

/** Messages API request fields. */
export interface AnthropicRequest {
  system: AnthropicTextBlock[];
  tools: AnthropicTool[];
  /** `messages` then `{ role: "user", content: input }`, when the prompt has either. */
  messages?: unknown[];
}

/** Resolve the effective exposure for Anthropic: `bound` or `deferred`. */
export function anthropicExpose(p: Prompt, override?: AnthropicRenderOptions["expose"]): "bound" | "deferred" {
  const e = override ?? p.expose;
  return e === "bound" || e === "allowed" ? "bound" : "deferred";
}

/**
 * Messages API request fields: `system` blocks with cache markers on the static and session tiers (two of the four
 * allowed, never on a tool, so never on a deferred tool), `tools`, and `messages` when the prompt has messages or
 * input.
 *
 *     await client.messages.create({ model, max_tokens: 1024, ...renderAnthropic(session.prompt(input)) });
 */
export function renderAnthropic(p: Prompt, options: AnthropicRenderOptions = {}): AnthropicRequest {
  const cache = options.cache ?? true;
  const system: AnthropicTextBlock[] = systemTiers(p).map(({ tier, text }) => {
    const block: AnthropicTextBlock = { type: "text", text };
    if (cache && tier !== "turn") {
      // Longer TTLs must come first, so only the static marker takes the 1h TTL.
      block.cache_control =
        tier === "static" && options.cacheTtl === "1h" ? { type: "ephemeral", ttl: "1h" } : { type: "ephemeral" };
    }
    return block;
  });
  const toTool = (t: Parameters<typeof jsonTool>[0], deferred: boolean): AnthropicTool => {
    const j = jsonTool(t);
    return {
      name: j.name,
      description: j.description,
      input_schema: j.input_schema,
      ...(j.provider_options?.anthropic ?? {}),
      ...(deferred && { defer_loading: true as const }),
    };
  };
  const messages = conversation(p, (content) => ({ role: "user", content }));
  let tools: AnthropicTool[];
  if (anthropicExpose(p, options.expose) === "bound") tools = p.tools.map((t) => toTool(t, false));
  else {
    const { eager, deferred } = deferredLayout(p);
    tools = [...eager.map((t) => toTool(t, false)), ...deferred.map((t) => toTool(t, true))];
  }
  return { system, tools, ...(messages && { messages }) };
}

/** A `tool_result` content block. */
export interface AnthropicToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content: Array<{ type: "text"; text: string } | { type: "tool_reference"; tool_name: string }>;
  is_error?: true;
}

/**
 * A `tool_result` block for a `session.call` result. Under `deferred` (the default), a successful load_skill result
 * also carries `tool_reference` blocks for the newly bound tools, so they become callable without changing the tools
 * array.
 *
 *     const block = anthropicToolResult(await session.call(use.name, use.input, { callId: use.id }), use.id);
 */
export function anthropicToolResult(
  result: ToolResult,
  toolUseId: string,
  options: { expose?: "bound" | "deferred" } = {},
): AnthropicToolResultBlock {
  const content: AnthropicToolResultBlock["content"] = [{ type: "text", text: result.content }];
  if ((options.expose ?? "deferred") === "deferred" && result.load?.status === "loaded") {
    for (const t of result.load.tools) content.push({ type: "tool_reference", tool_name: t });
  }
  return { type: "tool_result", tool_use_id: toolUseId, content, ...(!result.ok && { is_error: true as const }) };
}
