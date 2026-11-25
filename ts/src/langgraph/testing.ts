import { AIMessage } from "@langchain/core/messages";
import { FakeBuiltModel } from "@langchain/core/testing";
import type { StructuredTool } from "@langchain/core/tools";
import type { Script } from "../testing/index.js";

/** A `FakeBuiltModel` that also records the names of the tools bound for each model call. */
export class ScriptedChatModel extends FakeBuiltModel {
  /** Tool names bound for each model call, in call order. */
  readonly boundTools: string[][] = [];

  override bindTools(tools: Parameters<FakeBuiltModel["bindTools"]>[0]): ReturnType<FakeBuiltModel["bindTools"]> {
    this.boundTools.push(
      tools.map((t) => (t as StructuredTool).name ?? (t as { function?: { name: string } }).function?.name ?? ""),
    );
    return super.bindTools(tools);
  }
}

/**
 * A scripted LangChain chat model (`fakeModel()` from `@langchain/core/testing`): each call plays the next step of a
 * Context `script()` as tool calls or a final message. No network, no key. `model.boundTools[i]` holds the names of the
 * tools the agent bound for model call `i`, and `model.calls[i].messages` what it sent.
 *
 *     const model = scriptedModel(script(load("refunds"), call("issue_refund", { order_id: "A-1001" }), say("Done")));
 *     const agent = createAgent({ model, tools: [], middleware: [withSkills(skills)] });
 */
export function scriptedModel(s: Script, options: { toolName?: string } = {}): ScriptedChatModel {
  const model = new ScriptedChatModel();
  const toolName = options.toolName ?? "load_skill";
  s.steps.forEach((step, i) => {
    if (step.kind === "say") model.respond(new AIMessage(step.text));
    else if (step.kind === "load")
      model.respondWithTools([{ name: toolName, args: { name: step.skill }, id: `call_${i + 1}` }]);
    else model.respondWithTools([{ name: step.tool, args: step.args, id: `call_${i + 1}` }]);
  });
  return model;
}
