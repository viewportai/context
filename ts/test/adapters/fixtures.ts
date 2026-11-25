import { defineTool } from "@viewportai/core";
import { defineSkill, type RegistryOptions, SkillRegistry } from "../../src/index.js";
import { TOOLS } from "../helpers.js";

/** The registry every adapter test uses: refunds binds lookup_order and issue_refund, docs binds search_docs. */
export const support = (options: RegistryOptions = {}) =>
  new SkillRegistry(
    [
      defineSkill({
        name: "refunds",
        description: "Refund damaged orders. Use when a customer asks for money back.",
        instructions: "Look up the order first.",
        tools: ["lookup_order", "issue_refund"],
      }),
      defineSkill({
        name: "docs",
        description: "Answer from the help center.",
        instructions: "Cite articles.",
        tools: ["search_docs", "draft_reply"],
      }),
    ],
    { tools: TOOLS, instructions: "You are a support agent.", ...options },
  );

export const REFUND_TOOLS = ["load_skill", "lookup_order", "issue_refund"];

/**
 * `support()` with a fresh `issue_refund` that counts its runs, so a test can prove a refused call never ran.
 * (Patching `execute` on a `defineTool` result proves nothing: core runs the raw tool behind it.)
 */
export const spiedSupport = (options: RegistryOptions = {}) => {
  const runs = { count: 0 };
  const refund = defineTool({
    name: "issue_refund",
    description: "Refund an order.",
    input_schema: {
      type: "object",
      properties: { order_id: { type: "string" }, amount: { type: "number" } },
      required: ["order_id", "amount"],
    },
    execute: async ({ order_id }: { order_id: string }) => {
      runs.count++;
      return { refund_id: `R-${order_id.slice(2)}` };
    },
  });
  const tools = TOOLS.map((t) => (t.name === "issue_refund" ? refund : t));
  return { registry: support({ tools, ...options }), runs };
};
