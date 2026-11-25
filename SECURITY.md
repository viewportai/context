# Security policy

Please report vulnerabilities privately through GitHub security advisories on `viewportai/context`, not in public
issues. We aim to acknowledge reports within three working days.

Things we consider in scope: path traversal through skill resources, prompt or tool-binding bypasses (a tool callable
while its skill is not loaded), denial of service through crafted `SKILL.md` or YAML, and anything that executes
code from a skill folder. Viewport Context never executes skill scripts.
