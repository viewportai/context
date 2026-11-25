---

name: refunds
description: Issue refunds for damaged, late or wrong orders. Use when a customer asks for money back.
tools: [lookup_order, issue_refund]
requires: [support-voice]
---

# Refunds

1. Look up the order. Never refund an order you have not looked up.
2. Refund the order total for damaged or wrong items, shipping only for late ones.
3. Refunds over $100 need a human: say so and stop.
