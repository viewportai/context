---
name: browser-checkout-testing
description: "Test interactive web flows end to end, such as sign-up, search, cart and checkout: click, type, fill forms, pick options, upload files and handle dialogs, verifying each step. Use for QA of forms and multi-step flows."
tools: [browser_click, browser_type, browser_fill_form, browser_select_option, browser_press_key, browser_handle_dialog, browser_file_upload]
requires: [browser-navigation]
---

# Checkout and form flow testing

Treat a flow test like a script with assertions: act, wait, verify, repeat. Navigation and snapshots come from `browser-navigation`.

## Steps

1. **Plan the path** in plain words before touching the browser: "home, search 'blue mug', open first result, add to cart, checkout as guest, pay with test card, see confirmation".
2. **Act on refs from a fresh snapshot.** Every interaction takes `target` (a ref or unique selector) and a human-readable `element` description.
   - `browser_click` for buttons and links.
   - `browser_type` for a single field; set `submit: true` to press Enter afterwards; `slowly: true` for fields with per-keystroke handlers like autocomplete.
   - `browser_fill_form` for several fields in one call: each with `target`, `name`, `type` (`textbox`, `checkbox`, `radio`, `combobox`, `slider`) and `value`.
   - `browser_select_option` for native dropdowns with `values`.
   - `browser_press_key` for Escape, Tab, ArrowDown and shortcuts.
   - `browser_file_upload` with absolute `paths` after clicking the file input.
3. **Dialogs.** A native `alert`, `confirm` or `prompt` blocks everything. Respond with `browser_handle_dialog` (`accept`, and `promptText` for prompts).
4. **Verify after each step.** Wait for the expected text, then snapshot. Check totals, item counts and error messages, not just that the page changed.
5. **Report** pass or fail per step, with the exact text you saw at the failure point.

## Test data

Use the provider's documented test values only, such as test card numbers in a sandbox. Never enter real payment details, real personal data, or submit a live purchase. If the environment looks like production, stop and ask.

## Edge cases worth one run each

- Required field left empty: is the error clear and next to the field?
- Invalid email or postal code.
- Quantity zero or 999.
- Back button after payment.
- Double-click on "Pay".

## Pitfalls

- Autocomplete widgets often need `slowly: true` and a click on the suggestion.
- Disabled buttons still appear in snapshots; check the disabled state before assuming a click worked.
- Refs change after re-render. Snapshot again rather than reusing old refs.

## Worked example: guest checkout

1. `browser_navigate` to the staging store, snapshot, dismiss the cookie banner with `browser_click`.
2. `browser_type` "blue mug" into the search box with `submit: true`; `browser_wait_for` text "results".
3. `browser_click` the first product, then "Add to cart". Wait for the cart badge to read 1.
4. `browser_click` "Checkout", choose "Continue as guest".
5. `browser_fill_form` with email, name, address, postal code and country (a `combobox`), using clearly fake test data.
6. Enter the sandbox card in the payment iframe fields with `browser_type`, then `browser_click` "Pay".
7. `browser_wait_for` text "Order confirmed". Snapshot and compare the total with item price plus shipping plus tax from the cart page. Report both numbers.

## Writing the report

Lead with the verdict, then the evidence:

> FAIL at step 7. Confirmation shows $18.40; cart showed $16.00 + $2.40 shipping + $1.36 tax = $19.76. Tax is missing on the confirmation page. Screens: cart and confirmation snapshots saved.

Keep each run independent. Start a fresh tab or isolated context so cart state from an earlier run does not leak into the next one.
