---
name: notion-database-queries
description: "Read structured data from Notion databases: inspect a database and its data sources, query rows with filters and sorts, read long property values, and list row templates. Use for questions like which tasks are overdue or what is in the content calendar."
tools: [API-post-search, API-retrieve-a-database, API-retrieve-a-data-source, API-query-data-source, API-retrieve-a-page-property, API-list-data-source-templates]
---

# Notion database queries

In the current API a database is a container and its rows live in one or more **data sources**. You query data sources, not databases.

## Steps

1. If you only have a name, find the database with `API-post-search` (`query` set to its title). Then `API-retrieve-a-database` with `database_id` to get its data source IDs.
2. `API-retrieve-a-data-source` to read the schema: property names, types and select options. Filters must use these exact names and option values.
3. `API-query-data-source` with `data_source_id`, a `filter` and `sorts`. Page through with `start_cursor`. Use `filter_properties` to return only the columns you need.
4. Long values (rollups, relations with many items, long text) may be truncated in query results. Fetch them with `API-retrieve-a-page-property`.
5. Present a short table, not raw JSON.

## Filter example: overdue tasks assigned to Sam

```json
{
  "and": [
    { "property": "Due", "date": { "before": "2026-11-25" } },
    { "property": "Status", "status": { "does_not_equal": "Done" } },
    { "property": "Owner", "people": { "contains": "<sam-user-id>" } }
  ]
}
```

Sort with `[{ "property": "Due", "direction": "ascending" }]`.

## Templates

`API-list-data-source-templates` shows the row templates people use. Mention them when the user is about to create rows by hand.

## Pitfalls

- Property names are case and space sensitive.
- People filters need user IDs; look them up with `notion-comments-and-people`.
- Date filters compare in UTC unless a time zone is given.
