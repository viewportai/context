---
name: memory-maintenance
description: "Audit and clean the knowledge graph: review everything stored, fix wrong facts, merge duplicates and delete what the user wants forgotten. Use when the user asks what you remember, says forget something, or memory looks stale or contradictory."
tools: [read_graph, search_nodes, delete_entities, delete_observations, delete_relations]
requires: [knowledge-graph-memory]
---

# Memory maintenance

Deletions are permanent. Show what will go, then delete.

## "What do you remember about me?"

1. `read_graph` with `observationLimit: 0` for a cheap overview: names, types and counts.
2. Open the entities that matter with `open_nodes` (from `knowledge-graph-memory`) and summarize in plain language. Do not dump JSON.

## "Forget X"

1. `search_nodes` to find every entity, observation and relation that mentions X.
2. Decide the scope:
   - A whole thing: `delete_entities` removes the entity, its observations and every relation touching it.
   - One fact: `delete_observations` with `entityName` and the exact observation strings.
   - One link: `delete_relations` with `from`, `to`, `relationType`. Both entities stay.
3. Confirm with the user when the scope is ambiguous ("forget my old job": the employer entity, or only the relation?).
4. Search again to verify nothing remains.

## Merging duplicates

The graph has no merge call. To merge `Priya S.` into `Priya`:

1. `open_nodes` on both.
2. `add_observations` to `Priya` for facts only the duplicate has.
3. `create_relations` to recreate the duplicate's relations on `Priya`.
4. `delete_entities` on `Priya S.`.

## Fixing a wrong fact

Delete the old observation, add the corrected one. Do not leave both; contradictions confuse later recall.

## Pitfalls

- `read_graph` without limits returns everything and can be very large. Filter by `entityTypes` when you can.
- Observation deletes need the exact text. Copy it from a read, do not retype it.
