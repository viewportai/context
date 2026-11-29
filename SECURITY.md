# Security policy

`@viewportai/context` and `viewport-context` load skill folders and decide which tools an agent may call (per-skill
tool binding). We treat tool-binding bypasses, path traversal through skill resources and anything that executes code
from a skill folder as security issues.

## Reporting a vulnerability

Please do not open a public issue.

Report it privately through GitHub: open the **Security** tab of
[github.com/viewportai/context](https://github.com/viewportai/context/security) and choose **Report a vulnerability**.
If you can't use GitHub, email **hello@getviewport.com** with "security" in the subject.

Include what you can: the affected version or commit, a description, steps or a proof of concept, and the impact
you see. We acknowledge reports within 3 business days and keep you updated until a fix ships. We credit
reporters in the release notes unless you prefer otherwise.

## Supported versions

Security fixes land on the latest minor release.

## Scope

In scope: both packages (skill loading and validation, sessions and the binding guard, prompt assembly, adapters, the
CLI) and the skill spec and conformance vectors in this repository. Out of scope by design: executing skill scripts
(Viewport Context never runs them; that is the host's job) and the behavior of the agent frameworks it adapts to.

## Known limits

These are known and accepted for 0.1. None lets a skill outside a session's `allow` load or bind its tools.

- **History restores loads, never gates.** A conversation passed as `messages` (or to `sync`) replays the model's
  answered `load_skill` calls and input triggers over past user messages. A client could forge those, but they give
  nothing the model could not ask for itself. Tool calls in a history are never replayed, so a forged, failed or
  refused call cannot fire a `tool_called` trigger: those fire only from calls the live session ran and saw succeed.
- **Saved state is trusted inside the grant.** Whoever can write a session's saved state (`state=`, LangGraph graph
  state through `update_state` or a server's thread state endpoint) can load any skill inside the session's `allow`,
  including a trigger skill before its trigger fires. Keep state on the server. The LangGraph adapter treats graph
  state as client-writable: without `trustState` only model loads are restored from it. Input triggers replay from the
  messages and the router runs again over the user messages, so a forged entry cannot load a `manual`, router or
  trigger skill, and untrusted state cannot supply `sent` (repeated `sent` entries count once anywhere). A restored
  router entry is refused when no router is configured.
- **Resource reads check, then read.** `read_skill_resource` resolves the path, checks it stays inside the skill and
  is a regular file under 1 MiB, then reads it by path. Someone with write access to the skills folder could swap in
  a symlink between the two steps. Opening once and checking the open file is planned for 0.2.
- **A plain `tool_called` trigger fires on any call that returns.** A tool that reports failure as a value (for
  example `{ verified: false }`) still counts as a successful call. When a trigger gates tools, add `result` with a
  matcher on the return value (`{ tool_called: verify_identity, result: { verified: true } }`), or make the tool throw
  on failure.
- **Resources list the whole skill folder.** With `resources` on, every file in a skill folder except dot files and
  `node_modules` is listed and readable by the model. Keep secrets out of skill folders.
- **The Claude Agent SDK adapter is a preview.** The SDK does not tell the adapter where one model message ends, so
  a second tool call in the same model message as a skill load may run before the step opens; grants still hold, so only
  tools of allowed skills can run. The core session and the other adapters are the guaranteed surface.
- **Skill instructions are trusted content.** Catalog descriptions are escaped, but a loaded skill's instructions go
  into the prompt as written. Review third-party skill folders before loading them, as you would any prompt you ship.
- **Discovery widens where skills come from.** With `discover: "agents"` in the config, skills are also read from
  `<cwd>/.agents/skills`, `<cwd>/.claude/skills`, `~/.agents/skills` and `~/.claude/skills`. Without an `allow` list,
  any skill there can bind registry tools.
  Set `allow` whenever discovery is on, and do it if your agent can write the working directory.
- **The config file runs as code.** Without a skills path, `loadSkills()` imports `viewport.config.*` (and Python
  `load_skills()` reads `pyproject.toml`) from the working directory, and so does the CLI when you run it without a
  skills directory (`viewport-context lint`). Passing a path reads no config file unless you set `config`. Keep that
  directory under your control when you rely on the config file.
