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
