---
name: browser-debugging
description: "Diagnose broken web pages from inside the browser: console errors, failed or slow network requests, response bodies, and page state inspected with JavaScript. Use when a page is blank, a button does nothing, or an API call fails in the UI."
tools: [browser_console_messages, browser_network_requests, browser_network_request, browser_evaluate, browser_run_code_unsafe]
requires: [browser-navigation]
---

# Browser debugging

Reproduce first (with `browser-navigation`), then read the evidence the browser already collected.

## Steps

1. **Console.** `browser_console_messages` with `level: "error"`. Stack traces and failed asset loads are usually the fastest clue. Use `all: true` if the error happened before the last navigation.
2. **Network.** `browser_network_requests` with `static: false` to hide successful images and scripts. Add `filter: "/api/"` to focus. Look for 4xx, 5xx, CORS failures, and requests that never complete.
3. **One request in depth.** `browser_network_request` with the `index` from the list. Read status, request payload and response body. Use `part` to fetch only headers or body when the full record is large.
4. **Page state.** `browser_evaluate` with a small function: `() => window.__APP_STATE__?.user`, `() => document.querySelectorAll('[aria-invalid=true]').length`, or `(el) => getComputedStyle(el).display` with a `target`.
5. **Summarize** as: symptom, evidence (the exact error or status), likely cause, suggested fix.

## browser_run_code_unsafe

It runs arbitrary Playwright code in the server process. Treat it as a last resort, only on pages and machines the user controls, and only with code you wrote and can explain. Prefer `browser_evaluate`, which runs inside the page.

## Example

"The Save button on settings does nothing."

1. Click Save, then `browser_console_messages` level error: `TypeError: cannot read properties of undefined (reading 'id')`.
2. `browser_network_requests` filter `/api/settings`: no request fired.
3. `browser_evaluate` `() => window.currentUser`: `undefined`.
4. Conclusion: the handler expects a loaded user; the profile request returned 401 earlier, so the session expired.

## Pitfalls

- Response bodies can contain personal data or tokens. Summarize; do not paste them wholesale.
- Use `filename` to save large logs to a file instead of flooding the context.
