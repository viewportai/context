import { existsSync } from "node:fs";
import { defineConfig } from "tsup";

// One entry per subpath export (package.json "exports"). Adapter folders are built by their own engineers; an entry
// is included only once its source exists, so the core builds on its own.
const subpaths = [
  "ai-sdk",
  "langgraph",
  "claude-agent-sdk",
  "openai-agents",
  "mastra",
  "anthropic",
  "openai",
  "gemini",
  "otel",
];
const present = subpaths.filter((p) => existsSync(`src/${p}/index.ts`));

export default defineConfig({
  entry: {
    index: "src/index.ts",
    "testing/index": "src/testing/index.ts",
    cli: "src/cli.ts",
    ...Object.fromEntries(present.map((p) => [`${p}/index`, `src/${p}/index.ts`])),
  },
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "es2022",
  platform: "neutral",
  splitting: true,
  treeshake: true,
  // Optional at runtime, loaded with dynamic import only when used: never bundled.
  external: ["jiti", "gpt-tokenizer", "@opentelemetry/api", "vitest", /^node:/],
  // Keep `node:` specifiers: edge runtimes with Node compatibility (Cloudflare `nodejs_compat`) resolve only those.
  removeNodeProtocol: false,
});
