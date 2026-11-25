---
name: structured-reasoning
description: Work through a hard, multi-step problem as an explicit sequence of numbered thoughts that can be revised or branched. Use for planning, debugging with many hypotheses, or design trade-offs where the first idea is often wrong.
tools: [sequentialthinking]
---

# Structured reasoning

`sequentialthinking` records one thought per call. It helps when a problem has more moving parts than you can hold in one pass. It is overhead for simple questions; skip it there.

## When it pays off

- The plan is not obvious and will need revision.
- Several hypotheses compete (a flaky test, a performance regression).
- A decision has trade-offs the user will want to see laid out.

## How to use it

1. Start with `thoughtNumber: 1`, an honest `totalThoughts` estimate (5 is a fine start), and `nextThoughtNeeded: true`.
2. Each thought does one job: state the problem, list hypotheses, test one, conclude.
3. When a later thought shows an earlier one was wrong, record it with `isRevision: true` and `revisesThought: <n>`. Do not silently change course.
4. To explore an alternative, set `branchFromThought` and a short `branchId` like `"cache-theory"`.
5. Raise `totalThoughts` or set `needsMoreThoughts` if the estimate was low. Lower it if you are done early.
6. Finish with `nextThoughtNeeded: false` on a thought that states the answer and how confident you are.

## Example outline: slow API endpoint

1. Symptom: p95 went from 120 ms to 900 ms after Tuesday's deploy.
2. Hypotheses: new N+1 query, cache disabled, larger payload.
3. Test: payload size unchanged per logs, so drop hypothesis 3.
4. Revision of 2: cache hit rate is normal, so it is the query.
5. Conclusion: the new `include=owner` triggers a query per row. Fix with a join.

## Pitfalls

- The tool does not fetch data. Gather evidence with other tools between thoughts.
- Keep thoughts short. A wall of text per thought defeats the purpose.
- Share the conclusion with the user, not the whole chain, unless they ask.
