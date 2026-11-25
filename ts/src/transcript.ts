/** A tool call found in a message list, in any common provider or framework shape. */
export interface FoundCall {
  readonly id: string | undefined;
  readonly name: string;
  readonly args: Record<string, unknown>;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseArgs(v: unknown): Record<string, unknown> {
  if (isObj(v)) return v;
  if (typeof v === "string") {
    try {
      const parsed: unknown = JSON.parse(v);
      return isObj(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

function str(v: unknown): string | undefined {
  return typeof v === "string" ? v : undefined;
}

/** One message or item to the tool calls it contains. */
function callsIn(m: unknown): FoundCall[] {
  if (!isObj(m)) return [];
  const out: FoundCall[] = [];
  // OpenAI Responses item { type: "function_call", name, arguments, call_id }, and the OpenAI Agents SDK's run
  // history item, which spells it callId.
  if (m.type === "function_call" && typeof m.name === "string") {
    out.push({ id: str(m.call_id) ?? str(m.callId) ?? str(m.id), name: m.name, args: parseArgs(m.arguments) });
    return out;
  }
  // OpenAI Chat / LangChain: tool_calls: [{ id, function: { name, arguments } } | { id, name, args }]
  const toolCalls = m.tool_calls ?? (isObj(m.kwargs) ? m.kwargs.tool_calls : undefined);
  if (Array.isArray(toolCalls)) {
    for (const c of toolCalls) {
      if (!isObj(c)) continue;
      const fn = isObj(c.function) ? c.function : undefined;
      const name = str(fn?.name) ?? str(c.name);
      if (name) out.push({ id: str(c.id), name, args: parseArgs(fn ? fn.arguments : c.args) });
    }
  }
  // Content blocks: Anthropic { type: "tool_use", id, name, input }, AI SDK { type: "tool-call", toolCallId, toolName, input }
  const content = m.content ?? m.parts;
  if (Array.isArray(content)) {
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "tool_use" && typeof b.name === "string")
        out.push({ id: str(b.id), name: b.name, args: parseArgs(b.input) });
      else if (b.type === "tool-call" && typeof b.toolName === "string") {
        out.push({ id: str(b.toolCallId), name: b.toolName, args: parseArgs(b.input ?? b.args) });
      } else if (b.part_kind === "tool-call" && typeof b.tool_name === "string") {
        out.push({ id: str(b.tool_call_id), name: b.tool_name, args: parseArgs(b.args) });
      }
    }
  }
  return out;
}

/** Every tool call in a message list, in order. */
export function findToolCalls(messages: readonly unknown[]): FoundCall[] {
  return messages.flatMap(callsIn);
}

/** The class name of a serialized LangChain message (`{ lc: 1, id: [..., "AIMessage"], kwargs }`). */
function lcClass(m: Record<string, unknown>): string | undefined {
  return Array.isArray(m.id) && m.lc !== undefined ? str(m.id.at(-1)) : undefined;
}

/** LangChain message instances expose `type` ("ai", "human", "tool") or `_getType()`. */
function lcType(m: Record<string, unknown>): string | undefined {
  if (typeof m.type === "string") return m.type;
  const getType = (m as { _getType?: () => unknown })._getType;
  return typeof getType === "function" ? str(getType.call(m)) : undefined;
}

/** True for a message the model wrote: only those can carry tool calls a session should honor. */
export function isModelMessage(m: unknown): boolean {
  if (!isObj(m)) return false;
  if (m.role === "assistant") return true;
  if (m.type === "function_call") return true; // OpenAI Responses item (the model's output)
  if (m.kind === "response") return true; // Pydantic AI ModelResponse
  if (m.role === "ai") return true; // LangChain dict form
  const cls = lcClass(m);
  if (cls !== undefined) return cls === "AIMessage" || cls === "AIMessageChunk";
  const t = lcType(m);
  if (t === "ai" || t === "AIMessageChunk") return true;
  // A serialized LangChain message without its class id: only AI messages carry tool_calls.
  return m.role === undefined && isObj(m.kwargs) && Array.isArray(m.kwargs.tool_calls);
}

/** The text of a user message (any common shape), or undefined. */
export function userText(m: unknown): string | undefined {
  if (!isObj(m)) return undefined;
  const cls = lcClass(m);
  const body = cls !== undefined && isObj(m.kwargs) ? m.kwargs : m;
  const isUser =
    m.role === "user" || cls === "HumanMessage" || (cls === undefined && lcType(m) === "human") || m.kind === "request";
  if (!isUser) return undefined;
  const content = m.kind === "request" ? m.parts : body.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const p of content) {
    if (!isObj(p)) continue;
    if ((p.type === "text" || p.type === "input_text") && typeof p.text === "string") parts.push(p.text);
    else if (p.part_kind === "user-prompt" && typeof p.content === "string") parts.push(p.content);
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/** Ids of tool calls that have a result in the transcript, in any common shape. */
export function answeredCallIds(messages: readonly unknown[]): Set<string> {
  const ids = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") ids.add(v);
  };
  for (const m of messages) {
    if (!isObj(m)) continue;
    const cls = lcClass(m);
    const body = cls !== undefined && isObj(m.kwargs) ? m.kwargs : m;
    if (m.type === "function_call_output") add(m.call_id); // OpenAI Responses
    if (m.type === "function_call_result") add(m.callId ?? m.call_id); // OpenAI Agents SDK run history
    if (m.role === "tool" || cls === "ToolMessage" || lcType(m) === "tool") add(body.tool_call_id); // Chat, LangChain
    const content = body.content ?? m.parts;
    if (!Array.isArray(content)) continue;
    for (const b of content) {
      if (!isObj(b)) continue;
      if (b.type === "tool_result")
        add(b.tool_use_id); // Anthropic
      else if (b.type === "tool-result")
        add(b.toolCallId); // AI SDK
      else if (b.part_kind === "tool-return" || b.part_kind === "retry-prompt") add(b.tool_call_id); // Pydantic AI
    }
  }
  return ids;
}

/** One replayable event of a conversation, in order. */
export type TranscriptEvent =
  | { readonly kind: "input"; readonly text: string }
  | { readonly kind: "call"; readonly call: FoundCall; readonly answered: boolean };

/**
 * A conversation as the events a session replays: user inputs (for triggers) and the model's tool calls, each marked
 * answered when its result is in the transcript. Tool calls in messages the model did not write are ignored.
 */
export function transcriptEvents(messages: readonly unknown[]): TranscriptEvent[] {
  const answered = answeredCallIds(messages);
  const out: TranscriptEvent[] = [];
  for (const m of messages) {
    const text = userText(m);
    if (text !== undefined) out.push({ kind: "input", text });
    if (!isModelMessage(m)) continue;
    for (const call of callsIn(m)) {
      out.push({ kind: "call", call, answered: call.id !== undefined && answered.has(call.id) });
    }
  }
  return out;
}
