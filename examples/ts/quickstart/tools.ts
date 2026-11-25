import { defineTool } from "@viewportai/core";

// Wire names (`lookup_order`) are what SKILL.md files bind, not the variable names.
export const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id.",
  input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  execute: async ({ order_id }: { order_id: string }) => ({ order_id, status: "delivered", total: 42.5 }),
});

export const issueRefund = defineTool({
  name: "issue_refund",
  description: "Refund an order, in dollars.",
  input_schema: {
    type: "object",
    properties: { order_id: { type: "string" }, amount: { type: "number", minimum: 0 } },
    required: ["order_id", "amount"],
  },
  execute: async ({ order_id }: { order_id: string }) => ({ refund_id: `R-${order_id}` }),
});

export const searchDocs = defineTool({
  name: "search_docs",
  description: "Search the help center.",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  execute: async ({ query }: { query: string }) => [`How to report ${query}`],
});
