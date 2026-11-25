import { defineTool } from "@viewportai/core";

export const lookupOrder = defineTool({
  name: "lookup_order",
  description: "Look up an order by id.",
  input_schema: { type: "object", properties: { order_id: { type: "string" } }, required: ["order_id"] },
  execute: async ({ order_id }: { order_id: string }) => ({ order_id, status: "delivered", total: 42.5 }),
});

export const issueRefund = defineTool({
  name: "issue_refund",
  description: "Refund an order.",
  input_schema: {
    type: "object",
    properties: { order_id: { type: "string" }, amount: { type: "number" } },
    required: ["order_id", "amount"],
  },
  execute: async ({ order_id }: { order_id: string }) => ({ refund_id: `R-${order_id.slice(2)}` }),
});

export const searchDocs = defineTool({
  name: "search_docs",
  description: "Search the help center.",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
  execute: async ({ query }: { query: string }) => [`Result for ${query}`],
});

export const draftReply = defineTool({
  name: "draft_reply",
  description: "Draft a reply to the customer.",
  input_schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  execute: async ({ text }: { text: string }) => ({ draft: text }),
});

export const TOOLS = [lookupOrder, issueRefund, searchDocs, draftReply];
