---
name: mcp-client-conformance
description: "Exercise an MCP client against the reference everything server to check it renders every content type: text, images, annotations, resource links and embedded resources, structured content and simple arguments. Use when testing or debugging an MCP client implementation."
tools: [echo, get-sum, get-tiny-image, get-annotated-message, get-resource-links, get-resource-reference, get-structured-content, gzip-file-as-resource]
---

# MCP client conformance

The everything server exists to test clients. Each tool returns one kind of result; call them in order and check how the client handles each.

## Checklist

| Check | Call | Expect |
|---|---|---|
| Round trip | `echo` with `message: "héllo 世界"` | Same string back, Unicode intact |
| Numeric args | `get-sum` with `a: 2`, `b: 40.5` | `42.5` |
| Image content | `get-tiny-image` | An image block the client displays or acknowledges |
| Annotations | `get-annotated-message` with `messageType: "error"` and `includeImage: true` | Priority and audience annotations preserved |
| Resource links | `get-resource-links` with `count: 3` | Three links the client can follow |
| Embedded resource | `get-resource-reference` with `resourceType` and `resourceId` | Resource shown inline with URI |
| Structured output | `get-structured-content` with a `location` | JSON matching the declared output schema, plus text fallback |
| Binary resource | `gzip-file-as-resource` with `outputType: "resource"` | Base64 blob with gzip MIME type |

## Steps

1. Run the checklist top to bottom. Record pass, fail or partial per row with what the client actually showed.
2. For failures, capture the raw JSON-RPC response if the client exposes it; it separates server bugs from client rendering bugs.
3. Report a table and list client fixes in priority order: data loss first (dropped content blocks), then rendering.

## Pitfalls

- These tools are fixtures. Their outputs are not meaningful data; never present them to an end user as real information.
- Some behavior differs between protocol versions. Note the version the client negotiated.
