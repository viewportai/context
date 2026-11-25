/**
 * Anthropic Messages API, for your own tool-use loop (`@anthropic-ai/sdk`). The registry is shared; the session is
 * rebuilt from your `messages` on every call (the transcript is the state).
 *
 *     import { withSkills } from "@viewportai/context/anthropic";
 *     const ctx = withSkills(skills);
 *     const messages: MessageParam[] = [{ role: "user", content: "My order A-1001 arrived damaged." }];
 *     for (;;) {
 *       const res = await client.messages.create({ model, max_tokens: 1024, ...(await ctx.request(messages)) });
 *       messages.push({ role: "assistant", content: res.content });
 *       if (res.stop_reason !== "tool_use") break;
 *       messages.push({ role: "user", content: await ctx.toolResults(messages) });
 *     }
 *
 * Under `expose: "deferred"` (what `auto` means here) every bindable tool is declared up front with
 * `defer_loading`, and a load_skill result carries `tool_reference` blocks for the tools it binds, so the tools array
 * and the cached prefix never change as skills load.
 *
 * @module
 */
import type { SkillRegistry } from "../registry.js";
import {
  type AnthropicRenderOptions,
  type AnthropicRequest,
  type AnthropicToolResultBlock,
  anthropicToolResult,
  renderAnthropic,
} from "../render/anthropic.js";
import { HostLoop, type LoopOptions, type LoopRequestOptions } from "../render/loop.js";
import type { Session } from "../session.js";

export type { AnthropicRequest, AnthropicToolResultBlock } from "../render/anthropic.js";
export type { LoopOptions, LoopRequestOptions } from "../render/loop.js";

/** What {@link withSkills} returns: two calls for a Messages API tool-use loop. */
export interface AnthropicSkills {
  /** `system`, `tools` and `messages` for `messages.create`, with cache markers. Spread it into the request. */
  request(messages: readonly unknown[], options?: LoopRequestOptions): Promise<Required<AnthropicRequest>>;
  /**
   * Run the last assistant message's `tool_use` blocks (every one without a `tool_result` yet), in order, and return
   * the `tool_result` blocks for the next user message. Unbound tools are refused with a message, never run.
   */
  toolResults(messages: readonly unknown[], options?: LoopOptions): Promise<AnthropicToolResultBlock[]>;
  /** The session as of these messages, for inspection (`loadedNames`, `prompt().budget`) or saving `state`. */
  session(messages: readonly unknown[], options?: LoopOptions): Promise<Session>;
}

/** A Messages API tool-use loop helper for a registry. Safe to create once at module scope. */
export function withSkills(registry: SkillRegistry, options: AnthropicRenderOptions = {}): AnthropicSkills {
  const loop = new HostLoop(registry, answered);
  return {
    async request(messages, opts = {}) {
      const prompt = await loop.prompt(messages, opts);
      const r = renderAnthropic(prompt, options);
      return { ...r, messages: r.messages ?? [] };
    },
    async toolResults(messages, opts = {}) {
      const expose = options.expose ?? registry.options.expose;
      const mode = expose === "bound" || expose === "allowed" ? "bound" : "deferred";
      const results = await loop.run(messages, opts);
      return results.map(({ call, result }) => anthropicToolResult(result, call.id, { expose: mode }));
    },
    session: (messages, opts = {}) => loop.prepare(messages, opts),
  };
}

/** Ids of `tool_use` blocks that already have a `tool_result`. */
function answered(messages: readonly unknown[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const m of messages) {
    const content = (m as { content?: unknown })?.content;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (b?.type === "tool_result" && typeof b.tool_use_id === "string") ids.add(b.tool_use_id);
    }
  }
  return ids;
}
