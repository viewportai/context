---
name: notion-schema-design
description: "Create or change the structure of Notion databases: new data sources with typed properties, added or renamed columns and select options. Use when the user wants a tracker, CRM or content calendar set up, or a database restructured."
tools: [API-create-a-data-source, API-update-a-data-source, API-retrieve-a-data-source]
requires: [notion-database-queries]
---

# Notion schema design

Schema changes affect everyone who uses the database and any automation reading it. Propose the schema in a table and get a yes first.

## Designing

Start from the questions people will ask, then pick property types that make those filters possible:

| Need | Property type |
|---|---|
| Workflow stage | `status` |
| Category with fixed options | `select` / `multi_select` |
| Owner | `people` |
| Deadline | `date` |
| Link to another database | `relation` |
| Computed value | `formula` / `rollup` |

## Creating

`API-create-a-data-source` with `parent` (the database or page), a `title`, and `properties` as a map from name to type config. Example for a simple bug tracker:

```json
{
  "Name": { "title": {} },
  "Status": { "select": { "options": [{ "name": "New" }, { "name": "In progress" }, { "name": "Fixed" }] } },
  "Severity": { "select": { "options": [{ "name": "S1" }, { "name": "S2" }, { "name": "S3" }] } },
  "Owner": { "people": {} },
  "Reported": { "date": {} }
}
```

## Changing

1. `API-retrieve-a-data-source` to see the current schema.
2. `API-update-a-data-source` with only the properties that change. Renaming is `{"Old name": {"name": "New name"}}`. Removing a property is `{"Name": null}` and deletes its data in every row: confirm explicitly.

## Pitfalls

- Renaming a property breaks filters, formulas and integrations that reference the old name. Warn.
- Changing a property's type can lose data (text to number). Prefer adding a new property and migrating.
- One title property per data source, always.
