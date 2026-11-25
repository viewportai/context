import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { estimateTokens } from "../src/tokens/estimate.js";

const vectors: Array<{ text: string; tokens: number }> = JSON.parse(
  readFileSync(new URL("../../spec/conformance/estimate/vectors.json", import.meta.url), "utf8"),
).vectors;

describe("estimateTokens", () => {
  it("matches every conformance vector", () => {
    const mismatches = vectors.filter((v) => estimateTokens(v.text) !== v.tokens);
    expect(mismatches).toEqual([]);
  });
  it("is zero for empty text and monotone in repetition", () => {
    expect(estimateTokens("")).toBe(0);
    expect(estimateTokens("hello world ".repeat(10))).toBeGreaterThan(estimateTokens("hello world"));
  });
});
