import type { Model, ModelRequest, ModelResponse } from "@openai/agents";
import { Usage } from "@openai/agents";
import type { Script } from "../testing/index.js";

/** An OpenAI Agents `Model` that replays a Context script. */
export type ScriptedModel = Model & {
  /** Every request the runner sent, in order: instructions, tools (only the enabled ones) and input. */
  readonly requests: readonly ModelRequest[];
  /** Tool names the model saw on each request. */
  readonly toolNames: ReadonlyArray<readonly string[]>;
};

/**
 * A scripted OpenAI Agents model: each model call plays the next step of a Context `script()` (load_skill or a tool
 * call, then text), with no network and no key. `requests` records what the runner sent, so a test can assert
 * which tools were enabled at each turn.
 *
 *     const model = scriptedModel(script(load("refunds"), call("lookup_order", { order_id: "A-1001" }), say("Done")));
 *     const agent = withSkills(skills, new Agent({ name: "support", model }));
 *     await run(agent, "Refund A-1001", { context: skills.session() });
 *     model.toolNames[1]; // ["load_skill", "lookup_order", "issue_refund"]
 */
export function scriptedModel(s: Script, options: { toolName?: string } = {}): ScriptedModel {
  const toolName = options.toolName ?? "load_skill";
  const requests: ModelRequest[] = [];
  const toolNames: string[][] = [];
  let i = 0;
  const respond = (request: ModelRequest): ModelResponse => {
    requests.push(request);
    toolNames.push(
      request.tools.map((t) => {
        const d = t as { name?: string; type: string };
        return d.name ?? d.type;
      }),
    );
    const step = s.steps[i++];
    const usage = new Usage();
    if (!step || step.kind === "say") {
      return {
        usage,
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: step?.text ?? "" }],
          },
        ],
      } as ModelResponse;
    }
    const name = step.kind === "load" ? toolName : step.tool;
    const args = step.kind === "load" ? { name: step.skill } : step.args;
    return {
      usage,
      output: [
        { type: "function_call", callId: `call_${i}`, name, arguments: JSON.stringify(args), status: "completed" },
      ],
    } as ModelResponse;
  };
  return {
    requests,
    toolNames,
    async getResponse(request: ModelRequest) {
      return respond(request);
    },
    // biome-ignore lint/correctness/useYield: a scripted model never streams; the runner only calls getResponse here.
    async *getStreamedResponse() {
      throw new Error("scriptedModel: streaming is not scripted; use run() without stream: true.");
    },
  };
}
