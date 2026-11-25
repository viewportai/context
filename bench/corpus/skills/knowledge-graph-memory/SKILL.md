---
name: knowledge-graph-memory
description: Remember durable facts about people, projects and preferences in a knowledge graph, and recall them later. Use when the user says remember this, asks what you know about someone or something, or shares stable context worth keeping.
tools: [create_entities, create_relations, add_observations, search_nodes, open_nodes]
---

# Knowledge graph memory

The graph has three parts: **entities** (a named thing with a type), **observations** (short facts attached to an entity), and **relations** (directed, active-voice links between entities).

## Recall first

Before answering a question that memory could inform, call `search_nodes` with a keyword (`query: "Priya"`), then `open_nodes` with the exact names you found to get their relations. Keep `limit` small (5 to 10) and set `observationLimit` if entities are large.

## Remembering

1. **Is it worth keeping?** Durable: preferences, roles, relationships, decisions, recurring constraints. Not durable: today's mood, one-off numbers, anything the user asked you not to store.
2. **Does the entity exist?** `search_nodes` first. `create_entities` skips names that already exist and reports them in `skipped`; it does not merge.
3. **New entity:** `create_entities` with `name` (proper name, consistent casing), `entityType` (`person`, `project`, `organization`, `preference`, `place`), and initial `observations`.
4. **Existing entity:** `add_observations` with `entityName` and `contents`.
5. **Link things:** `create_relations` with `from`, `to`, `relationType` in active voice: `works_on`, `manages`, `prefers`, `lives_in`.

## Writing observations

One fact per string, self-contained, dated when it might change:

- Good: `"Prefers morning meetings (stated 2026-11-20)"`
- Bad: `"likes mornings and also said the thing about the API and is busy"`

## Example

User: "Remember that Priya leads the billing migration and wants weekly written updates."

1. `search_nodes` "Priya", then "billing migration".
2. `create_entities`: `Priya` (person), `Billing migration` (project).
3. `add_observations` to Priya: "Wants weekly written updates on the billing migration".
4. `create_relations`: Priya `leads` Billing migration.

## Pitfalls

- Never store secrets, passwords, health or financial identifiers.
- Names are the keys. "Priya", "priya" and "Priya S." become three people. Normalize.
- Tell the user what you stored, briefly.

## Choosing entity types

Keep a small, stable vocabulary so later searches and filters work. A reasonable starting set:

| Type | Use for | Example observation |
|---|---|---|
| person | colleagues, friends, family the user mentions | "Prefers Slack over email" |
| project | named efforts with an end | "Target launch is Q1 2027" |
| organization | companies, teams, clubs | "User's team uses GitLab" |
| preference | standing user preferences | "Wants answers in bullet points" |
| place | home city, office, frequent venues | "Office is near Union Square" |

Add a new type only when none of these fit, and reuse it consistently afterwards.

## Relation naming

Relations read as sentences: `Priya leads Billing migration`, `User works_at Acme`, `Acme uses Postgres`. Use snake_case verbs in the present tense. Avoid vague types like `related_to`; they make the graph hard to query.
