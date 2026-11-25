import type { Prompt } from "../prompt.js";
import { conversation, type JsonTool, jsonTool } from "./shared.js";

/** The provider-neutral request `prompt.render("generic")` returns. */
export interface GenericRequest {
  readonly system: string;
  readonly tools: readonly JsonTool[];
  readonly deferred_tools: readonly JsonTool[];
  readonly breakpoints: readonly string[];
  readonly prefix: { readonly static: string; readonly session: string };
  /** `messages` then `{ role: "user", content: input }`, when the prompt has either. */
  readonly messages?: readonly unknown[];
}

/**
 * Provider-neutral request: system text, visible tools, deferrable tools, cache hints.
 *
 *     const { system, tools } = renderGeneric(session.prompt("hi"));
 */
export function renderGeneric(p: Prompt): GenericRequest {
  const messages = conversation(p, (content) => ({ role: "user", content }));
  return {
    system: p.system,
    tools: p.tools.map(jsonTool),
    deferred_tools: p.deferredTools.map(jsonTool),
    breakpoints: p.breakpoints,
    prefix: { static: p.prefix.static, session: p.prefix.session },
    ...(messages && { messages }),
  };
}
