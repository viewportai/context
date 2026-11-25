import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

// Every temp dir a test (or the public skillsDir helper) creates lands here, inside the repo, and the global teardown
// deletes the whole directory, so a test run leaves nothing in the system temp dir.
const TMP = fileURLToPath(new URL("../.tmp/vitest", import.meta.url));

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    env: { TMPDIR: TMP, TEMP: TMP, TMP: TMP },
    globalSetup: ["test/global-setup.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Re-export barrels have no logic; generated code is covered by codegen's own check.
      exclude: [
        "src/index.ts",
        "src/testing/index.ts",
        "src/tokens/index.ts",
        "src/generated/**",
        "src/{ai-sdk,langgraph,claude-agent-sdk,openai-agents,mastra,anthropic,openai,gemini}/**",
      ],
      thresholds: { lines: 90, statements: 90, functions: 90, branches: 85 },
    },
  },
});
