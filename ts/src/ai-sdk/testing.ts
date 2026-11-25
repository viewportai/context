import type { LanguageModel } from "ai";
import type { Script } from "../testing/index.js";

/** An AI SDK 7 language model (specification v4). */
export type ScriptedLanguageModel = Extract<LanguageModel, { readonly specificationVersion: "v4" }> & {
  /** The options of every model call, in order: what the SDK sent (tools, prompt, tool choice). */
  readonly calls: ReadonlyArray<Record<string, unknown>>;
};

/**
 * A scripted AI SDK model: each model call plays the next step of a Context `script()` (load_skill or a tool call,
 * then text), with no network and no key. Works with `generateText`, `streamText` and `ToolLoopAgent`. `calls`
 * records what the SDK sent, so a test can assert which tools the model saw at each step.
 *
 *     const model = scriptedModel(script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done")));
 *     await generateText({ model, prompt: "Refund A-1001", stopWhen: isStepCount(5), ...withSkills(skills) });
 *     model.calls[1].tools; // load_skill, lookup_order, issue_refund
 */
export function scriptedModel(s: Script, options: { toolName?: string } = {}): ScriptedLanguageModel {
  const steps = s.steps;
  const toolName = options.toolName ?? "load_skill";
  const calls: Array<Record<string, unknown>> = [];
  let i = 0;
  const next = () => {
    const step = steps[i++];
    const usage = {
      inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
      outputTokens: { total: 0, text: 0, reasoning: 0 },
    };
    if (!step || step.kind === "say") {
      return {
        content: [{ type: "text" as const, text: step?.text ?? "" }],
        finishReason: { unified: "stop" as const, raw: "stop" },
        usage,
        warnings: [],
      };
    }
    const name = step.kind === "load" ? toolName : step.tool;
    const args = step.kind === "load" ? { name: step.skill } : step.args;
    return {
      content: [{ type: "tool-call" as const, toolCallId: `call_${i}`, toolName: name, input: JSON.stringify(args) }],
      finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
      usage,
      warnings: [],
    };
  };
  const model = {
    specificationVersion: "v4" as const,
    provider: "viewport",
    modelId: "scripted",
    supportedUrls: {},
    calls,
    async doGenerate(opts: Record<string, unknown>) {
      calls.push(opts);
      return next();
    },
    async doStream(opts: Record<string, unknown>) {
      calls.push(opts);
      const r = next();
      const parts: unknown[] = [{ type: "stream-start", warnings: [] }];
      for (const c of r.content) {
        if (c.type === "text") {
          parts.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: c.text });
          parts.push({ type: "text-end", id: "t" });
        } else parts.push(c);
      }
      parts.push({ type: "finish", finishReason: r.finishReason, usage: r.usage });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const p of parts) controller.enqueue(p);
            controller.close();
          },
        }),
      };
    },
  };
  return model as unknown as ScriptedLanguageModel;
}
