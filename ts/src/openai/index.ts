/**
 * OpenAI Responses API (or Chat Completions), for your own tool-use loop (`openai`). The registry is shared; the
 * session is rebuilt from your conversation on every call (the transcript is the state).
 *
 *     import { withSkills } from "@viewportai/context/openai";
 *     const ctx = withSkills(skills);
 *     const input: ResponseInputItem[] = [{ role: "user", content: "My order A-1001 arrived damaged." }];
 *     for (;;) {
 *       const res = await client.responses.create({ model, ...(await ctx.request(input)) });
 *       input.push(...res.output);
 *       const results = await ctx.toolResults(input);
 *       if (results.length === 0) break;
 *       input.push(...results);
 *     }
 *
 * `expose: "allowed"` declares every bindable tool in a stable order and restricts with `tool_choice`
 * `allowed_tools`, so the cached prefix survives skill loads; the default (`bound`) sends only bound tools.
 *
 * @module
 */
import type { SkillRegistry } from "../registry.js";
import { HostLoop, type LoopOptions, type LoopRequestOptions } from "../render/loop.js";
import { type OpenAIRenderOptions, renderOpenAI } from "../render/openai.js";
import type { Session } from "../session.js";

export type { LoopOptions, LoopRequestOptions } from "../render/loop.js";
export type { OpenAIRenderOptions } from "../render/openai.js";

/** A Responses API `function_call_output` item. */
export interface FunctionCallOutput {
  type: "function_call_output";
  call_id: string;
  output: string;
}

/** A Chat Completions tool message. */
export interface ChatToolMessage {
  role: "tool";
  tool_call_id: string;
  content: string;
}

/** What {@link withSkills} returns: two calls for a tool-use loop. */
export interface OpenAISkills<R> {
  /**
   * Request fields to spread into `responses.create` (`instructions`, `tools`, `input`, `tool_choice` under
   * `allowed`) or `chat.completions.create` (`messages`, `tools`).
   */
  request(conversation: readonly unknown[], options?: LoopRequestOptions): Promise<Record<string, unknown>>;
  /**
   * Run every function call in the conversation that has no output yet, in order, and return the items to append.
   * Empty when there is nothing to run (the model answered). Unbound tools are refused with a message, never run.
   */
  toolResults(conversation: readonly unknown[], options?: LoopOptions): Promise<R[]>;
  /** The session as of this conversation, for inspection or saving `state`. */
  session(conversation: readonly unknown[], options?: LoopOptions): Promise<Session>;
}

/** A tool-use loop helper for a registry. Safe to create once at module scope. */
export function withSkills(
  registry: SkillRegistry,
  options?: OpenAIRenderOptions & { api?: "responses" },
): OpenAISkills<FunctionCallOutput>;
export function withSkills(
  registry: SkillRegistry,
  options: OpenAIRenderOptions & { api: "chat" },
): OpenAISkills<ChatToolMessage>;
export function withSkills(
  registry: SkillRegistry,
  options: OpenAIRenderOptions = {},
): OpenAISkills<FunctionCallOutput | ChatToolMessage> {
  const chat = options.api === "chat";
  const loop = new HostLoop(registry, answered);
  return {
    async request(conversation, opts = {}) {
      return renderOpenAI(await loop.prompt(conversation, opts), options);
    },
    async toolResults(conversation, opts = {}) {
      const results = await loop.run(conversation, opts);
      return results.map(({ call, result }) =>
        chat
          ? { role: "tool" as const, tool_call_id: call.id, content: result.content }
          : { type: "function_call_output" as const, call_id: call.id, output: result.content },
      );
    },
    session: (conversation, opts = {}) => loop.prepare(conversation, opts),
  };
}

/** Call ids that already have an output: Responses `function_call_output` items and Chat `tool` messages. */
function answered(conversation: readonly unknown[]): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const m of conversation) {
    const item = m as { type?: unknown; call_id?: unknown; role?: unknown; tool_call_id?: unknown };
    if (item?.type === "function_call_output" && typeof item.call_id === "string") ids.add(item.call_id);
    if (item?.role === "tool" && typeof item.tool_call_id === "string") ids.add(item.tool_call_id);
  }
  return ids;
}
