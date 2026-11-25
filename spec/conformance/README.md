# Conformance vectors

The contract between the TypeScript and Python implementations of Viewport Context. Both must reproduce every
`expect` value here exactly: token counts, digests, prompt bytes, load decisions, events. TypeScript is the
reference: expectations are generated from it and committed, and a change to any of them is a behavior change that
the Python port must follow.

```
make conformance            # node scripts/conformance.mjs: runs both languages, fails if either fails
cd ts && UPDATE_CONFORMANCE=1 corepack pnpm exec vitest run test/conformance.test.ts   # regenerate (review the diff)
```

## Files

Every suite is `<suite>/vectors.json`:

```json
{ "description": "...", "cases": [{ "id": "kebab-case", "input": { ... }, "expect": ... }] }
```

| Suite | `input` | `expect` |
|---|---|---|
| `estimate` | (older format: `vectors: [{ text, tokens }]`) | the default estimator's count |
| `skills` | `skill_md`, optional `file`, `dir_name`, `sidecar` (text of agents/viewport.yaml, reported as file `agents/viewport.yaml`), `resources`, `strict` | `{ skill?, issues: [{ path, code, line? }], warnings: [...] }`. `skill` is the full parsed Skill (wire keys) including `hash`, `frontmatter_keys` and `extensions`. Issue order is significant (see below); messages are not compared |
| `tools` | `tool: { name, description?, input_schema }` | `{ text, digest, estimate, words }`: the counted text (`stableJson({ description, input_schema, name })`, description `""` when absent), `jcsDigest` of the schema object, `countTool` with the estimator and with the word counter |
| `text` | `fn` (`first_sentence`, `normalize`, `truncate`), `text`, and for truncate `cap` and `counter` | the resulting string |
| `prompt`, `loads`, `transcript` | a scenario (below) | `{ registry_digest, steps: [{ output, events }] }` |

### Scenarios

```json
{
  "registry": {
    "skills": [ { "name": "...", "description": "...", "instructions": "...", "tools": [], "requires": [], "loading": "model", "triggers": [], "priority": 50, "resources": [] } ],
    "tools":  [ { "name": "...", "description": "...", "input_schema": {} } ],
    "options": { "counter": "estimate", "instructions": "...", "budget": 8000, "expose": "auto", "catalog": "system", "catalog_limit": 64, "on_over_budget": "reject", "always": [], "required": [], "allow": [], "resources": false, "tool_name": "load_skill", "ambient": [], "unbound": "error", "router": "keyword" }
  },
  "session": { "...": "session option overrides, same keys" },
  "state": { "v": 1, "loaded": [] },
  "messages": [],
  "steps": [ { "op": "..." } ]
}
```

- Skills are inline definitions (`defineSkill` / `Skill(...)`); their `resources` are listed but unreadable (no
  source folder), which the `resources` case relies on.
- Options use wire (snake_case) keys. `counter` is `estimate` (default) or `words` (the testing word counter: one
  token per run of characters other than ASCII space, tab, LF, CR, FF, VT; a tool costs the words of its name plus
  the words of its description).
- Every tool returns the string `"<name> ok"` when executed.
- `state` and `messages` are passed to `registry.session(...)`. Events emitted while the session is constructed are
  not recorded.

Steps and their `output`:

| `op` | Does | `output` |
|---|---|---|
| `load` (`skill`) | `session.load(skill)` | `{ result: LoadResult }` or `{ error: code }` |
| `unload` (`skill`) | `session.unload(skill)` | `{ result: boolean }` or `{ error: code }` |
| `call` (`tool`, `args`, `call_id?`) | `await session.call(tool, args, { callId })` | the ToolResult without `value` |
| `next_step` | `session.nextStep()`: the model's next step begins (tools bound by `load_skill` in the previous step become callable) | `{ result: true }` |
| `parallel` (`calls: [{ tool, args }]`) | start every call, then await them all | list of ToolResults without `value` |
| `prompt` (`input?`, `extra?`, `messages?`) | `session.prompt(input, { extra, messages })` | `prompt.toJSON()` plus `render` |
| `state` | read | `{ state, loaded: [{ name, via, tier, tokens }], visible }` |
| `sync` (`messages`) | `session.sync(messages)` | `{ loaded, visible }` |

`events` lists every Context event (`skill_load`, `skill_unload`, `context_assembly`) the step emitted, in order, as
JSON. `prompt.toJSON()` is `{ sections: [{ id, tier, tokens, required, priority? }], system, tool_names,
stable_tool_names, deferred_tool_names, tokens, budget: { input_tokens, used, remaining, ok, scope, sections },
breakpoints, prefix: { static, session }, dropped }` (`input_tokens` and `remaining` are `null` without a budget).
`render` maps a name to the `stableJson` of `prompt.render(...)`:

| key | call |
|---|---|
| `anthropic` | `render("anthropic")` |
| `anthropic_bound` | `render("anthropic", { expose: "bound", cacheTtl: "1h" })` |
| `openai` | `render("openai", { cacheKey: true })` |
| `openai_allowed` | `render("openai", { expose: "allowed" })` |
| `openai_chat` | `render("openai", { api: "chat", expose: "allowed" })` |
| `gemini` | `render("gemini")` |
| `generic` | `render("generic")` |

### Comparing

JSON values compare structurally after parsing: key order is irrelevant, array order is significant, numbers compare
by value, absent keys are absent (not `null`) unless stated. Strings compare byte for byte.

Issue order in `skills`: strict mode lists fatal frontmatter issues first (anything about `name` or `description`,
and YAML or frontmatter shape errors), then, in this order, sidecar YAML and schema issues, sidecar/frontmatter
conflicts (sidecar key order), other frontmatter schema issues (core's order: path, then code), and the name/directory
mismatch. Lenient mode (`strict: false`) puts the non-fatal ones in `warnings` in the same order; a fatal problem moves
everything to `warnings` and yields no skill.
