---
name: library-docs-lookup
description: Look up current, version-specific documentation and code examples for a programming library before writing code against it. Use when the user asks how to use an API, hits a deprecation, or names a library version.
tools: [resolve-library-id, query-docs]
---

# Library documentation lookup

Model memory of APIs goes stale. Check the docs when correctness matters or the user mentions a specific version.

## Steps

1. **Resolve the ID** with `resolve-library-id`: `libraryName` is the official name ("Next.js", "Pydantic"), `query` is what the user is trying to do. Skip this step only if the user gave an ID like `/vercel/next.js`.
2. Choose the best match by name, snippet count and reputation. If two are close (a library and its fork), pick the official one and mention the other.
3. **Query** with `query-docs`: `libraryId` from step 1, a specific `query` ("server actions with form validation", not "forms"), and `version` if the user pinned one.
4. Write the answer from the returned snippets. Keep imports and signatures exactly as documented.

## Example

"How do I define a discriminated union in Zod 4?"

1. `resolve-library-id` libraryName "Zod", query "discriminated union".
2. `query-docs` libraryId from the result, query "discriminated union", version "4".
3. Answer with a short example using `z.discriminatedUnion`.

## Pitfalls

- At most three resolve calls per question. If nothing matches, say so and answer from general knowledge with a warning.
- Never include secrets, proprietary code or customer data in queries; they go to an external service.
- If the docs and the user's installed version disagree, trust the installed version and point out the gap.
