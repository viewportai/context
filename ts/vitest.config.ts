import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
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
