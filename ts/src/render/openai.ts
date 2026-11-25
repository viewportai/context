import type { Prompt } from "../prompt.js";
import { conversation, jsonTool } from "./shared.js";

/** Options for `prompt.render("openai", options)`. */
export interface OpenAIRenderOptions {
  /** `responses` (default) or `chat` (Chat Completions). */
  api?: "responses" | "chat";
  /** Override the session's expose mode. `auto` and `deferred` mean `bound` here. */
  expose?: "auto" | "bound" | "deferred" | "allowed";
  /** Set `prompt_cache_key` to the first 32 hex digits of the static prefix digest, so sessions sharing it route together. */
  cacheKey?: boolean;
}

/** Resolve the effective exposure for OpenAI: `bound` or `allowed`. */
export function openaiExpose(p: Prompt, override?: OpenAIRenderOptions["expose"]): "bound" | "allowed" {
  return (override ?? p.expose) === "allowed" ? "allowed" : "bound";
}

/**
 * Responses API fields (`instructions`, `tools`, optional `tool_choice`, `prompt_cache_key` and `input`), or Chat
 * Completions fields (`messages` with one system message first, `tools`, optional `tool_choice`). Under
 * `expose: "allowed"` every bindable tool is declared in a stable order and `tool_choice` restricts to the bound
 * ones, so the cached prefix survives skill loads.
 *
 *     await client.responses.create({ model, ...renderOpenAI(session.prompt(input)) });
 */
export function renderOpenAI(p: Prompt, options: OpenAIRenderOptions = {}): Record<string, unknown> {
  const api = options.api ?? "responses";
  const mode = openaiExpose(p, options.expose);
  // Under `allowed` the declared array must not change as skills load: tools callable from the cached prefix in
  // prompt order, then every other bindable tool sorted by name (bound or not; tool_choice restricts).
  const stable = new Set(p.stableToolNames);
  const declared =
    mode === "allowed"
      ? [
          ...p.tools.filter((t) => stable.has(t.name)),
          ...[...p.tools.filter((t) => !stable.has(t.name)), ...p.deferredTools].sort((a, b) =>
            a.name < b.name ? -1 : 1,
          ),
        ]
      : [...p.tools];
  const tools = declared.map((t) => {
    const j = jsonTool(t);
    const extra = j.provider_options?.openai ?? {};
    return api === "responses"
      ? { type: "function", name: j.name, description: j.description, parameters: j.input_schema, ...extra }
      : {
          type: "function",
          function: { name: j.name, description: j.description, parameters: j.input_schema, ...extra },
        };
  });
  const turns = conversation(p, (content) => ({ role: "user", content }));
  const out: Record<string, unknown> = {};
  if (api === "responses") {
    out.instructions = p.system;
    if (turns) out.input = turns;
  } else {
    out.messages = [...(p.system ? [{ role: "system", content: p.system }] : []), ...(turns ?? [])];
  }
  out.tools = tools;
  if (mode === "allowed" && p.deferredTools.length > 0) {
    out.tool_choice =
      api === "responses"
        ? { type: "allowed_tools", mode: "auto", tools: p.toolNames.map((name) => ({ type: "function", name })) }
        : {
            type: "allowed_tools",
            allowed_tools: {
              mode: "auto",
              tools: p.toolNames.map((name) => ({ type: "function", function: { name } })),
            },
          };
  }
  if (options.cacheKey) out.prompt_cache_key = p.prefix.static.replace(/^sha256:/, "").slice(0, 32);
  return out;
}
