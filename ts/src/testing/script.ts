import type { Prompt } from "../prompt.js";
import type { Session, ToolResult } from "../session.js";

/** One scripted model step. */
export type Step =
  | { readonly kind: "load"; readonly skill: string }
  | { readonly kind: "call"; readonly tool: string; readonly args: Record<string, unknown> }
  | { readonly kind: "say"; readonly text: string };

/** The model calls load_skill. */
export const load = (skill: string): Step => ({ kind: "load", skill });
/** The model calls a tool. */
export const call = (tool: string, args: Record<string, unknown> = {}): Step => ({ kind: "call", tool, args });
/** The model answers with text and the run ends. */
export const say = (text: string): Step => ({ kind: "say", text });

/**
 * A scripted model: replays steps through `session.call`, building a prompt before each step. No framework, no key.
 *
 *     const run = await script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done")).run(session);
 */
export function script(...steps: Step[]): Script {
  return new Script(steps);
}

/** A list of scripted model steps. Run it against a session with `run()`. */
export class Script {
  constructor(readonly steps: readonly Step[]) {}

  /** Run against a session with an optional first user input. No framework, no model, no key. */
  async run(session: Session, input = "Scripted input."): Promise<Run> {
    const prompts: Prompt[] = [];
    const results: ToolResult[] = [];
    const messages: unknown[] = [];
    let output: string | undefined;
    let i = 0;
    for (const step of this.steps) {
      // The first prompt carries the input (renderers append it as the user turn); later ones carry the history.
      prompts.push(
        i === 0 ? session.prompt(input, { messages: [] }) : session.prompt(undefined, { messages: [...messages] }),
      );
      if (i === 0) messages.push({ role: "user", content: input });
      if (step.kind === "say") {
        output = step.text;
        messages.push({ role: "assistant", content: step.text });
        break;
      }
      const name = step.kind === "load" ? session.options.toolName : step.tool;
      const args = step.kind === "load" ? { name: step.skill } : step.args;
      const id = `call_${++i}`;
      messages.push({ role: "assistant", content: [{ type: "tool_use", id, name, input: args }] });
      const r = await session.call(name, args, { callId: id });
      results.push(r);
      messages.push({ role: "user", content: [{ type: "tool_result", tool_use_id: id, content: r.content }] });
    }
    return new Run(session, prompts, results, messages, output);
  }

  /** The tool calls this script makes, as `{ name, args }`, for building framework model fakes. */
  toolCalls(toolName = "load_skill"): Array<{ name: string; args: Record<string, unknown> }> {
    return this.steps
      .filter((s): s is Exclude<Step, { kind: "say" }> => s.kind !== "say")
      .map((s) => (s.kind === "load" ? { name: toolName, args: { name: s.skill } } : { name: s.tool, args: s.args }));
  }

  /** The final text, if the script ends with `say`. */
  get finalText(): string | undefined {
    const last = this.steps.at(-1);
    return last?.kind === "say" ? last.text : undefined;
  }
}

/** The record of a scripted run. */
export class Run {
  constructor(
    readonly session: Session,
    /** The prompt built before each model step. */
    readonly prompts: readonly Prompt[],
    readonly results: readonly ToolResult[],
    /** The conversation, in Anthropic message shape. */
    readonly messages: readonly unknown[],
    readonly output: string | undefined,
  ) {}

  /** Prefix breaks between consecutive steps, judged by the generic prefix digests. */
  get cacheInvalidations(): number {
    let n = 0;
    for (let i = 1; i < this.prompts.length; i++) {
      if (!(this.prompts[i - 1] as Prompt).sharesPrefixWith(this.prompts[i] as Prompt)) n++;
    }
    return n;
  }

  /**
   * Prefix breaks as a provider would see them: any change to the rendered tools array or to a cached system block
   * between consecutive steps counts as one invalidation.
   */
  cacheInvalidationsFor(provider: "anthropic" | "openai" | "gemini" | "generic"): number {
    const keys = this.prompts.map((p) => {
      const r = p.render<Record<string, unknown>>(provider);
      const sys = r.system;
      const cached = Array.isArray(sys)
        ? sys.filter((b: { cache_control?: unknown }) => b.cache_control)
        : (r.instructions ?? r.systemInstruction ?? sys);
      return JSON.stringify([r.tools ?? null, cached ?? null]);
    });
    let n = 0;
    for (let i = 1; i < keys.length; i++) {
      const a = keys[i - 1] as string;
      const b = keys[i] as string;
      if (a !== b) n++;
    }
    return n;
  }
}
