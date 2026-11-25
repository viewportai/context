import type { ExtraSection, Prompt } from "../prompt.js";
import type { SkillRegistry } from "../registry.js";
import type { Session, SessionState, ToolResult } from "../session.js";
import { type FoundCall, findToolCalls } from "../transcript.js";

/** Options shared by the host-loop helpers' `request` and `toolResults`. */
export interface LoopOptions {
  /**
   * Loads that are not in the transcript (code loads, a router pick you persisted). Model loads never need it.
   * Router and trigger picks made by `request` are remembered for the same conversation array on their own.
   */
  state?: SessionState;
}

/** Options for a host loop's `request`. */
export interface LoopRequestOptions extends LoopOptions {
  /** Turn-tier sections (retrieved snippets, the date) for this request. */
  extra?: readonly ExtraSection[];
}

/** One pending call and what `session.call` returned for it. */
export interface LoopResult {
  readonly call: FoundCall & { readonly id: string };
  readonly result: ToolResult;
}

/** @internal The provider-neutral half of the anthropic and openai host-loop helpers. */
export class HostLoop {
  readonly #remembered = new WeakMap<object, SessionState>();

  constructor(
    readonly registry: SkillRegistry,
    /** Ids of calls that already have a result in this transcript. */
    private readonly answered: (messages: readonly unknown[]) => ReadonlySet<string>,
  ) {}

  /** The session for the next request: the transcript replayed on top of remembered or given state. */
  async prepare(messages: readonly unknown[], options: LoopOptions): Promise<Session> {
    const first = messages[0];
    const key = typeof first === "object" && first !== null ? first : undefined;
    const carried = options.state ?? (key && this.#remembered.get(key));
    const session = this.registry.session({ ...(carried && { state: carried }), messages });
    // A new user turn: run the router (first turn only, inside prepare) and input triggers, and remember what they
    // loaded for the rest of this conversation array.
    const input = userText(messages.at(-1));
    if (input !== undefined) {
      await session.prepare(input);
      if (key) this.#remembered.set(key, session.state);
    }
    return session;
  }

  /** The prompt for the next request, with the conversation as its messages. */
  async prompt(messages: readonly unknown[], options: LoopRequestOptions): Promise<Prompt> {
    const session = await this.prepare(messages, options);
    return session.prompt(undefined, { messages, ...(options.extra && { extra: options.extra }) });
  }

  /**
   * Run every tool call in the transcript that has no result yet, in order, through `session.call` on a session
   * rebuilt from the messages before them (so a load_skill among them applies live, with its event).
   */
  async run(messages: readonly unknown[], options: LoopOptions): Promise<LoopResult[]> {
    const done = this.answered(messages);
    let cut = messages.length;
    const pending: Array<FoundCall & { id: string }> = [];
    for (let i = 0; i < messages.length; i++) {
      for (const c of findToolCalls([messages[i]])) {
        if (c.id === undefined || done.has(c.id)) continue;
        if (pending.length === 0) cut = i;
        pending.push(c as FoundCall & { id: string });
      }
    }
    if (pending.length === 0) return [];
    const session = await this.prepare(messages.slice(0, cut), options);
    const out: LoopResult[] = [];
    for (const call of pending)
      out.push({ call, result: await session.call(call.name, call.args, { callId: call.id }) });
    return out;
  }
}

/** The text of a user message, or undefined when it is not one (or only carries tool results). */
function userText(m: unknown): string | undefined {
  const msg = m as { role?: unknown; content?: unknown } | undefined;
  if (msg?.role !== "user") return undefined;
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return undefined;
  const text = msg.content
    .filter(
      (b: { type?: string; text?: unknown }) =>
        (b.type === "text" || b.type === "input_text") && typeof b.text === "string",
    )
    .map((b: { text: string }) => b.text)
    .join("\n");
  return text || undefined;
}
