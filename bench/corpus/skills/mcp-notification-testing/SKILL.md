---
name: mcp-notification-testing
description: "Test how an MCP client handles server-initiated traffic: list-changed and resource-updated notifications, log messages at every level, progress on long operations, header parameters and environment inspection. Use when debugging client notification, logging or progress handling."
tools: [trigger-list-changed, trigger-log-messages, trigger-long-running-operation, trigger-resource-update, toggle-simulated-logging, toggle-subscriber-updates, get-env, get-header-params]
requires: [mcp-client-conformance]
---

# MCP notification testing

Run `mcp-client-conformance` first so you know basic calls work. Then test the asynchronous paths, which is where most client bugs live.

## Steps

1. **Progress.** `trigger-long-running-operation` with `duration: 6` and `steps: 3`. The client should show three progress updates and then the result, without timing out.
2. **Logging.** `trigger-log-messages` sends one message per level. Check the client respects the log level it set and does not crash on unknown levels.
3. **List changes.** `trigger-list-changed` with `list` set to `tools`, `prompts` or `resources`. The client should refetch that list.
4. **Resource updates.** Subscribe to a resource in the client, then `trigger-resource-update` with its `uri`. The client should re-read it.
5. **Legacy toggles.** `toggle-simulated-logging` and `toggle-subscriber-updates` only apply to 2025-era protocol clients. Skip them on newer versions and note it.
6. **Transport details.** `get-header-params` echoes a region argument and the header it arrived in (HTTP transports). `get-env` shows the server's environment with credential-like values masked, useful for confirming configuration reached the server.

## Report

One row per path: what was sent, what the client did, pass or fail. Include timings for progress.

## Pitfalls

- `get-env` output can still reveal paths and usernames. Do not paste it into public bug reports without trimming.
- Notifications on newer protocol versions arrive differently than on 2025-era versions. Always state which version you tested.
- Toggles are stateful. Turn them off when done.
