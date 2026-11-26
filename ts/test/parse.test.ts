import { SpecError } from "@viewportai/core";
import { describe, expect, it } from "vitest";
import { defineSkill, parseSkill } from "../src/index.js";

const md = (fm: string, body = "Do the thing.") => `---\n${fm}\n---\n${body}\n`;

describe("parseSkill", () => {
  it("parses Agent Skills fields and Viewport fields", () => {
    const r = parseSkill(
      md(
        "name: refunds\ndescription: Refund orders.\ntools: [issue_refund]\nrequires: [voice]\npriority: 70\nlicense: MIT\nallowed-tools: Read",
      ),
      { file: "skills/refunds/SKILL.md", dirName: "refunds", resources: ["scripts/a.py", "references/p.md"] },
    );
    expect(r.issues).toEqual([]);
    const s = r.skill;
    expect(s?.name).toBe("refunds");
    expect(s?.tools).toEqual(["issue_refund"]);
    expect(s?.requires).toEqual(["voice"]);
    expect(s?.priority).toBe(70);
    expect(s?.allowed_tools).toBe("Read");
    expect(s?.resources).toEqual(["references/p.md", "scripts/a.py"]);
    expect(s?.scripts).toEqual(["scripts/a.py"]);
    expect(s?.instructions).toBe("Do the thing.");
    expect(s?.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("rejects unknown keys with a suggestion and a line number", () => {
    const r = parseSkill(md("name: refunds\ndescription: x\ntols: [a]"), { file: "SKILL.md" });
    expect(r.skill).toBeUndefined();
    const issue = r.issues[0];
    expect(issue?.path).toBe("tols");
    expect(issue?.line).toBe(4);
    expect(issue?.suggestion).toBe("tools");
  });

  it("requires frontmatter", () => {
    expect(parseSkill("# no frontmatter").issues[0]?.code).toBe("context.frontmatter_missing");
  });

  it("enforces the Agent Skills name rules and the directory name", () => {
    expect(parseSkill(md("name: Bad_Name\ndescription: x")).issues[0]?.path).toBe("name");
    expect(parseSkill(md("name: a--b\ndescription: x")).issues[0]?.path).toBe("name");
    expect(parseSkill(md("name: ok\ndescription: x"), { dirName: "other" }).issues[0]?.code).toBe(
      "context.name_mismatch",
    );
  });

  it("accepts Claude Code keys and maps disable-model-invocation to manual", () => {
    const r = parseSkill(md("name: deploy\ndescription: x\ndisable-model-invocation: true\nwhen_to_use: deploys"));
    expect(r.issues).toEqual([]);
    expect(r.skill?.loading).toBe("manual");
    expect(r.skill?.extensions.claude_code).toEqual({ "disable-model-invocation": true, when_to_use: "deploys" });
  });

  it("reads Viewport fields from the sidecar, and a key in both places is an error", () => {
    const ok = parseSkill(md("name: a\ndescription: x"), { sidecar: { text: "tools: [t]\nloading: trigger\n" } });
    expect(ok.skill?.tools).toEqual(["t"]);
    expect(ok.skill?.loading).toBe("trigger");
    const clash = parseSkill(md("name: a\ndescription: x\ntools: [t]"), { sidecar: { text: "tools: [u]\n" } });
    expect(clash.issues.map((i) => i.code)).toContain("context.field_conflict");
    const bad = parseSkill(md("name: a\ndescription: x"), { sidecar: { text: "name: a\n" } });
    expect(bad.issues[0]?.path).toBe("name");
  });

  it("validates trigger matchers with core's matcher engine", () => {
    const r = parseSkill(md("name: a\ndescription: x\nloading: trigger\ntriggers:\n  - input: { regex: '(' }"));
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues[0]?.path).toMatch(/^triggers\[0\]\.input/);
  });

  it("lenient mode warns instead of failing, but still skips a skill without a description", () => {
    const warn = parseSkill(md("name: a\ndescription: x\nunknown_key: 1"), { strict: false, dirName: "b" });
    expect(warn.skill?.name).toBe("a");
    expect(warn.warnings.length).toBe(2);
    const skip = parseSkill(md("name: a"), { strict: false });
    expect(skip.skill).toBeUndefined();
  });

  it("normalizes text so hashes are stable across line endings and trailing spaces", () => {
    const a = parseSkill("---\r\nname: a\r\ndescription: x\r\n---\r\nline one  \r\nline two\r\n\r\n").skill;
    const b = parseSkill("---\nname: a\ndescription: x\n---\nline one\nline two\n").skill;
    expect(a?.hash).toBe(b?.hash);
    expect(a?.instructions).toBe("line one\nline two");
  });

  it("hash ignores location", () => {
    const a = parseSkill(md("name: a\ndescription: x"), { file: "one/a/SKILL.md" }).skill;
    const b = parseSkill(md("name: a\ndescription: x"), { file: "two/a/SKILL.md" }).skill;
    expect(a?.hash).toBe(b?.hash);
  });
});

describe("defineSkill", () => {
  it("validates like a file", () => {
    expect(() => defineSkill({ name: "Nope", description: "x" })).toThrow(SpecError);
    expect(defineSkill({ name: "ok", description: "x", instructions: "y" }).instructions).toBe("y");
  });
});

describe("YAML limits", () => {
  it("rejects deeply nested or oversized frontmatter, fast, and measures depth on what core parsed", () => {
    // Past core's own cap (256) the parse itself stops, fast.
    const huge = `---\nname: a\ndescription: A.\nmetadata: ${"[".repeat(16_000)}${"]".repeat(16_000)}\n---\n`;
    const t0 = performance.now();
    const r = parseSkill(huge, { dirName: "a" });
    expect(performance.now() - t0).toBeLessThan(500);
    expect(r.issues).toHaveLength(1);
    // Past Context's own limit (64), at the line of the value that goes too deep.
    const deep = `---\nname: a\ndescription: A.\nmetadata: ${"[".repeat(100)}${"]".repeat(100)}\n---\n`;
    expect(parseSkill(deep, { dirName: "a" }).issues.map((i) => [i.code, i.line])).toEqual([
      ["context.yaml_too_deep", 4],
    ]);
    // Brackets inside a quoted value are text, not nesting.
    const quoted = `---\nname: a\ndescription: "${"[".repeat(100)}"\n---\n`;
    expect(parseSkill(quoted, { dirName: "a" }).issues).toEqual([]);
    const big = `---\nname: a\ndescription: A.\nlicense: ${"x".repeat(70_000)}\n---\n`;
    expect(parseSkill(big, { dirName: "a" }).issues.map((i) => i.code)).toEqual(["context.yaml_too_large"]);
  });
});
