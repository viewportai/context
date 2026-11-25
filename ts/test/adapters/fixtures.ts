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
