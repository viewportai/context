---
name: visual-qa
description: "Check how a page looks and behaves visually: screenshots at different viewport sizes, dark mode and reduced motion, hover states, drag and drop, and dropped files. Use for responsive layout reviews, theme checks and visual bug reports."
tools: [browser_take_screenshot, browser_resize, browser_emulate_media, browser_hover, browser_drag, browser_drop]
requires: [browser-navigation]
---

# Visual QA

Snapshots tell you structure; screenshots tell you what a person sees. Use screenshots here, sparingly.

## Responsive pass

1. `browser_resize` to each breakpoint: 375x812 (phone), 768x1024 (tablet), 1440x900 (desktop).
2. At each size, `browser_take_screenshot` with `fullPage: true` and a descriptive `filename` like `pricing-375.png`.
3. Look for horizontal scroll, overlapping text, cut-off buttons, tap targets under 44 px, and images that do not scale.

## Theme and motion

- `browser_emulate_media` with `colorScheme: "dark"`, then screenshot. Check contrast of text on backgrounds and any hard-coded white panels.
- `reducedMotion: "reduce"`: animations should stop or shorten.
- Pass `null` for a feature to clear the override afterwards.

## Interaction states

- `browser_hover` over menus and tooltips, then screenshot the element only (`target`) to keep images small.
- `browser_drag` from `startTarget` to `endTarget` for sortable lists and kanban boards; verify order with a snapshot.
- `browser_drop` simulates files or data dragged in from outside the page (`paths` or `data`) for upload zones.

## Report format

For each issue: viewport or mode, screenshot filename, what is wrong, where (element), severity (blocks use, looks broken, polish).

## Pitfalls

- Screenshots are large in context. Prefer element screenshots and save to files.
- Fonts may load late. Wait for text before capturing.
- Do not judge colors from a compressed jpeg; use png.
