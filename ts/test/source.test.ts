import { mkdir, mkdtemp, readFile, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { exportSkills, fromDir, isResourcePath, loadSkills, parseSkill } from "../src/index.js";
import { skillsDir } from "../src/testing/index.js";
import { TOOLS } from "./helpers.js";

const skill = (name: string) => `---\nname: ${name}\ndescription: The ${name} skill.\n---\nBody.\n`;
const load = (dir: string, options = {}) => loadSkills(dir, { config: false, env: {}, ...options });

describe("fromDir", () => {
  it("scans direct children only unless recursive, skipping hidden folders and node_modules", async () => {
    const dir = await mkdtemp(join(tmpdir(), "viewport-src-"));
    for (const p of ["a", "group/b", ".hidden/c", "node_modules/d", "group/e/deeper"])
      await mkdir(join(dir, p), { recursive: true });
    await writeFile(join(dir, "a", "SKILL.md"), skill("a"));
    await writeFile(join(dir, "group", "b", "SKILL.md"), skill("b"));
    await writeFile(join(dir, ".hidden", "c", "SKILL.md"), skill("c"));
    await writeFile(join(dir, "node_modules", "d", "SKILL.md"), skill("d"));
    expect((await load(dir)).names).toEqual(["a"]);
    expect((await loadSkills(fromDir(dir, { recursive: true }), { config: false, env: {} })).names).toEqual(["a", "b"]);
    expect(await fromDir(join(dir, "missing"), { optional: true }).read()).toEqual([]);
  });

  it("refuses a SKILL.md symlinked outside the root and files over 1 MiB", async () => {
    const outside = await mkdtemp(join(tmpdir(), "viewport-out-"));
    await writeFile(join(outside, "SKILL.md"), skill("x"));
    const dir = await mkdtemp(join(tmpdir(), "viewport-src-"));
    await mkdir(join(dir, "x"));
    await symlink(join(outside, "SKILL.md"), join(dir, "x", "SKILL.md"));
    await expect(load(dir)).rejects.toThrow(/symlink outside/);
    const big = await mkdtemp(join(tmpdir(), "viewport-big-"));
    await mkdir(join(big, "b"));
    await writeFile(join(big, "b", "SKILL.md"), `${skill("b")}${"x".repeat(1024 * 1024)}`);
    await expect(load(big)).rejects.toThrow(/larger than 1 MiB/);
  });

  it("lists resources, keeping only symlinks to files inside the skill", async () => {
    const outside = await mkdtemp(join(tmpdir(), "viewport-out-"));
    await writeFile(join(outside, "secret.txt"), "secret");
    const dir = await skillsDir({
      r: { description: "R.", files: { "references/a.md": "A", "assets/b.csv": "1,2", ".git/x": "no" } },
    });
    const skillDir = join(dir, "r");
    await symlink(join(outside, "secret.txt"), join(skillDir, "references", "escape.md"));
    await symlink(join(skillDir, "references", "a.md"), join(skillDir, "references", "alias.md"));
    await symlink(outside, join(skillDir, "linked-dir"));
    await symlink(join(skillDir, "nope.md"), join(skillDir, "dangling.md"));
    const r = await load(dir, { resources: true });
    expect(r.get("r").resources).toEqual(["assets/b.csv", "references/a.md", "references/alias.md"]);
    expect(await r.readResource("r", "references/alias.md")).toBe("A");
    await expect(r.readResource("r", "references/escape.md")).rejects.toThrow(/no resource/);
  });

  it("confines resource reads even when the listing is tampered with", async () => {
    const outside = await mkdtemp(join(tmpdir(), "viewport-out-"));
    await writeFile(join(outside, "secret.txt"), "secret");
    const dir = await skillsDir({ r: { description: "R.", files: { "ok.md": "fine", "folder/x.md": "x" } } });
    const src = fromDir(dir);
    const [raw] = (await src.read()) as unknown as Array<{ text: string; file: string }>;
    const { skill: parsed } = parseSkill(raw?.text ?? "", { file: raw?.file ?? "" });
    if (!parsed) throw new Error("parse failed");
    await symlink(join(outside, "secret.txt"), join(dir, "r", "evil.md"));
    await expect(src.readResource?.(parsed, "evil.md")).rejects.toThrow(/outside skill/);
    await expect(src.readResource?.(parsed, "folder")).rejects.toThrow(/not a file/);
    expect(await src.readResource?.(parsed, "ok.md")).toBe("fine");
    await writeFile(join(dir, "r", "huge.md"), "x".repeat(1024 * 1024 + 1));
    await expect(src.readResource?.(parsed, "huge.md")).rejects.toThrow(/larger than 1 MiB/);
    await expect(src.readResource?.({ ...parsed, location: undefined } as never, "ok.md")).rejects.toThrow(
      /no directory/,
    );
  });

  it("reads resources through session.call, truncated to the resources cap", async () => {
    const long = Array.from({ length: 60 }, (_, i) => `Paragraph ${i} of the policy with several words.`).join("\n\n");
    const dir = await skillsDir({ r: { description: "R.", tools: ["lookup_order"], files: { "policy.md": long } } });
    const r = await load(dir, {
      resources: true,
      tools: TOOLS,
      unbound: "ambient",
      budget: { sections: { resources: 80 } },
    });
    const s = r.session();
    await s.call("load_skill", { name: "r" });
    const read = await s.call("read_skill_resource", { skill: "r", path: "policy.md" });
    expect(read.ok).toBe(true);
    expect(read.content).toMatch(/\[truncated [\d,]+ tokens\]$/);
    expect((await s.call("read_skill_resource", { skill: "r", path: "/etc/passwd" })).error?.type).toBe(
      "context.resource_path_invalid",
    );
  });

  it("validates resource paths", () => {
    for (const ok of ["a.md", "references/a.md", "a..b/c.md", "x/.y"]) expect(isResourcePath(ok)).toBe(true);
    for (const bad of ["", "/a", "../a", "a/../b", "a//b", "./a", "a\\b", "C:/x", "c:x", "a\0b", "a/"])
      expect(isResourcePath(bad)).toBe(false);
  });
});

describe("exportSkills", () => {
  it("writes portable folders that re-parse to the same hash", async () => {
    const dir = await skillsDir({
      refunds: {
        description: "Refund orders. Use for money back.",
        tools: ["issue_refund"],
        requires: ["voice"],
        priority: 70,
        body: "Be careful.\n\nCheck twice.",
        files: { "references/p.md": "P" },
      },
      voice: { description: "Tone.", loading: "always", body: "Be kind." },
      deploy: { description: "Deploy.", sidecar: "loading: manual\nversion: '2'\n" },
    });
    await writeFile(
      join(dir, "deploy", "SKILL.md"),
      `---\nname: deploy\ndescription: Deploy.\nwhen_to_use: deploys\nmetadata: {team: ops}\nlicense: MIT\n---\nShip it.\n`,
    );
    const r = await load(dir, { tools: TOOLS, unbound: "ambient" });
    const out = await mkdtemp(join(tmpdir(), "viewport-export-"));
    const result = await exportSkills(r, out, { portable: true });
    expect(result.files).toEqual([
      "deploy/SKILL.md",
      "deploy/agents/viewport.yaml",
      "refunds/SKILL.md",
      "refunds/agents/viewport.yaml",
      "refunds/references/p.md",
      "voice/SKILL.md",
      "voice/agents/viewport.yaml",
    ]);
    expect(result.omitted).toEqual([{ skill: "deploy", key: "when_to_use" }]);
    expect(await readFile(join(out, "refunds", "SKILL.md"), "utf8")).toBe(
      '---\nname: "refunds"\ndescription: "Refund orders. Use for money back."\n---\nBe careful.\n\nCheck twice.\n',
    );
    const again = await load(out, { tools: TOOLS, unbound: "ambient" });
    for (const n of r.names) expect(again.get(n).hash).toBe(r.get(n).hash);
    expect(again.lint({ portable: true }).filter((i) => i.code === "context.not_portable")).toEqual([]);

    const full = await mkdtemp(join(tmpdir(), "viewport-export-"));
    await exportSkills(r, full, { only: ["deploy"] });
    expect(await readFile(join(full, "deploy", "SKILL.md"), "utf8")).toContain('when_to_use: "deploys"\n');
    const reparsed = await load(full);
    expect(reparsed.get("deploy").hash).toBe(r.get("deploy").hash);
  });

  it("refuses to export resources of a skill without a folder", async () => {
    const { SkillRegistry, defineSkill } = await import("../src/index.js");
    const r = new SkillRegistry([defineSkill({ name: "a", description: "A.", resources: ["x.md"] })]);
    await expect(exportSkills(r, await mkdtemp(join(tmpdir(), "viewport-export-")))).rejects.toThrow(
      /no source folder/,
    );
  });
});

describe("confined skill files", () => {
  it("refuses a sidecar symlinked outside its skill or that is not a regular file", async () => {
    const fs = await import("node:fs/promises");
    const os = await import("node:os");
    const path = await import("node:path");
    const { execFileSync } = await import("node:child_process");
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "viewport-confined-"));
    try {
      const outside = path.join(root, "outside.yaml");
      await fs.writeFile(outside, "secret_api_key: x\n");
      const skill = path.join(root, "skills", "a");
      await fs.mkdir(path.join(skill, "agents"), { recursive: true });
      await fs.writeFile(path.join(skill, "SKILL.md"), "---\nname: a\ndescription: A.\n---\nBody.\n");
      await fs.symlink(outside, path.join(skill, "agents", "viewport.yaml"));
      await expect(loadSkills(path.join(root, "skills"))).rejects.toThrow(/outside/);
      await fs.rm(path.join(skill, "agents", "viewport.yaml"));
      // A FIFO in place of the sidecar used to block the load forever.
      execFileSync("mkfifo", [path.join(skill, "agents", "viewport.yaml")]);
      await expect(loadSkills(path.join(root, "skills"))).rejects.toThrow(/not a regular file/);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
