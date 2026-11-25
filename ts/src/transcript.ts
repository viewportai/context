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
  // OpenAI Responses item: { type: "function_call", name, arguments, call_id }
  if (m.type === "function_call" && typeof m.name === "string") {
    out.push({ id: str(m.call_id) ?? str(m.id), name: m.name, args: parseArgs(m.arguments) });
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
