#!/usr/bin/env node
// Runs spec/conformance in both languages and fails if either fails (make conformance).
// TypeScript: ts/test/conformance.test.ts. Python: python/tests/test_conformance.py.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const run = (label, cmd, args, cwd) => {
  console.log(`\n== ${label}: ${cmd} ${args.join(" ")}`);
  const r = spawnSync(cmd, args, { cwd, stdio: "inherit", shell: process.platform === "win32" });
  if (r.error) console.error(`${label}: ${r.error.message}`);
  return r.status === 0;
};

const ts = run(
  "typescript",
  "corepack",
  ["pnpm", "exec", "vitest", "run", "test/conformance.test.ts", "test/estimate.test.ts"],
  join(root, "ts"),
);

let py = false;
if (!existsSync(join(root, "python", "pyproject.toml"))) {
  console.error(
    "\n== python: python/pyproject.toml does not exist yet; the Python package is not set up, so conformance cannot pass.",
  );
} else if (!existsSync(join(root, "python", "tests", "test_conformance.py"))) {
  console.error("\n== python: python/tests/test_conformance.py does not exist yet.");
} else {
  py = run("python", "uv", ["run", "pytest", "tests/test_conformance.py", "-q"], join(root, "python"));
}

console.log(`\nconformance: typescript ${ts ? "passed" : "FAILED"}, python ${py ? "passed" : "FAILED"}`);
process.exit(ts && py ? 0 : 1);
