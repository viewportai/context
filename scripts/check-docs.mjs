#!/usr/bin/env node
// make docs: keep README.md and docs/ honest.
//
// 1. Every TypeScript and Python snippet is real.
//    - docs/*.mdx carry no copied code: TS and Python come only from `<include lang="ts">../../examples/...#region
//      </include>` (Fumadocs remarkInclude). Each include must point into examples/ (which `make examples` runs and
//      whose assertions pin every printed value) and name a region that exists (`// #region x`, `# region x`).
//    - README.md cannot include files on GitHub, so each non-blank line of its ```ts / ```python blocks must appear,
//      whitespace-collapsed and trailing comments included, in an example of that language.
//    Opt a README block out with `<!-- docs-check: skip -->` on the line before it; keep that rare.
// 2. Relative links resolve to files in the repo.
// 3. Every MDX page's frontmatter parses with core's strict YAML loader (the docs site reads it too) and has a string
//    `title` and `description`; every page (and every subfolder with a meta.json) is listed in its folder's meta.json
//    and every listed page exists; docs/index.mdx carries a status label. Needs core's TS build (`make build` or the
//    CI core step).
// 4. No em dashes anywhere in README, docs or examples.
// 5. Every example exists in both languages, except the pairs listed in COUNTERPARTS (a framework that exists in
//    one language only, paired with its closest native counterpart in the other).
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fail, log, repoRoot } from "./lib/proc.mjs";

// Core's YAML loader, through the TS package's dependency link (the docs site parses frontmatter the same strict way).
const { loadYaml } = await import(
  new URL("../ts/node_modules/@viewportai/core/dist/yaml/index.js", import.meta.url).href
);

const problems = [];
const rel = (p) => relative(repoRoot, p);

function walk(dir, keep) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const name of readdirSync(dir).sort()) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p, keep));
    else if (keep(p)) out.push(p);
  }
  return out;
}

const COUNTERPARTS = { ts: { "ai-sdk": "pydantic-ai" }, python: { "pydantic-ai": "ai-sdk" } };
const norm = (line) => line.trim().replace(/\s+/g, " ");
const LANGS = { ts: "ts", typescript: "ts", python: "python", py: "python" };

/** Every normalized line of every example file, per language. */
const corpus = { ts: new Set(), python: new Set() };
for (const lang of ["ts", "python"]) {
  const ext = lang === "ts" ? ".ts" : ".py";
  for (const f of walk(join(repoRoot, "examples", lang), (p) => extname(p) === ext)) {
    for (const line of readFileSync(f, "utf8").split("\n")) corpus[lang].add(norm(line));
  }
}

const docs = [join(repoRoot, "README.md"), ...walk(join(repoRoot, "docs"), (p) => /\.mdx?$/.test(p))];
let snippets = 0;
let skipped = 0;

for (const file of docs) {
  if (!existsSync(file)) {
    problems.push(`${rel(file)} is missing`);
    continue;
  }
  const text = readFileSync(file, "utf8");
  const lines = text.split("\n");
  if (text.includes("—")) problems.push(`${rel(file)}: contains an em dash`);

  // 1. Snippets.
  for (let i = 0; i < lines.length; i++) {
    const open = /^(\s*)```(\w+)?(.*)$/.exec(lines[i]);
    if (!open) continue;
    let end = i + 1;
    while (end < lines.length && !/^\s*```\s*$/.test(lines[end])) end++;
    const lang = LANGS[open[2] ?? ""];
    if (lang && file.endsWith(".mdx")) {
      problems.push(`${rel(file)}:${i + 1}: ${lang} code must be included from examples/, not copied`);
      i = end;
      continue;
    }
    const prev = norm(lines[i - 1] ?? "");
    const skip = /docs-check: skip/.test(prev);
    if (lang && skip) skipped++;
    if (lang && !skip) {
      snippets++;
      for (let j = i + 1; j < end; j++) {
        const l = norm(lines[j]);
        if (l && !corpus[lang].has(l)) problems.push(`${rel(file)}:${j + 1}: not in any ${lang} example: ${l}`);
      }
    }
    i = end;
  }

  // 1b. Includes.
  for (const m of text.matchAll(/<include([^>]*)>([^<]+)<\/include>/g)) {
    const spec = m[2].trim();
    const [path, region] = spec.split("#");
    const target = resolve(dirname(file), path);
    const where = `${rel(file)}: <include>${spec}`;
    if (!/\blang="/.test(m[1])) problems.push(`${where}: needs lang="..."`);
    if (!rel(target).startsWith("examples/")) problems.push(`${where}: must point into examples/`);
    if (!existsSync(target)) {
      problems.push(`${where}: file does not exist`);
      continue;
    }
    snippets++;
    if (region) {
      const marker = new RegExp(`^\\s*(//|#)\\s*#?region\\s+${region.replace(/[-]/g, "\\-")}\\s*$`, "m");
      if (!marker.test(readFileSync(target, "utf8"))) problems.push(`${where}: region "${region}" not found`);
    }
  }

  // 2. Relative links (markdown links and href attributes), ignoring anchors and URLs.
  for (const m of text.matchAll(/\]\(([^)\s]+)\)|href="([^"]+)"/g)) {
    const target = (m[1] ?? m[2] ?? "").split("#")[0];
    if (!target || /^[a-z]+:/i.test(target) || target.startsWith("/")) continue;
    const base = resolve(dirname(file), target);
    if (![base, `${base}.mdx`, `${base}.md`, join(base, "index.mdx")].some((p) => existsSync(p))) {
      problems.push(`${rel(file)}: broken link ${target}`);
    }
  }

  // 3. Frontmatter, parsed by core's YAML loader.
  if (file.endsWith(".mdx")) {
    const fm = /^---\n([\s\S]*?)\n---/.exec(text)?.[1];
    if (fm === undefined) problems.push(`${rel(file)}: missing frontmatter`);
    else {
      let data;
      try {
        data = loadYaml(fm, { file: rel(file) }).value;
      } catch (err) {
        for (const i of err.issues ?? [{ message: String(err) }]) {
          // +1: the frontmatter starts on the line after the opening ---.
          problems.push(`${rel(file)}:${(i.line ?? 0) + 1}: frontmatter is not valid YAML: ${i.message}`);
        }
      }
      if (data !== undefined) {
        for (const key of ["title", "description"]) {
          if (typeof data?.[key] !== "string" || data[key].trim() === "") {
            problems.push(`${rel(file)}: frontmatter needs a string ${key}`);
          }
        }
      }
    }
  }
}

// 3. meta.json files list exactly the pages in their folder.
for (const meta of walk(join(repoRoot, "docs"), (p) => p.endsWith("meta.json"))) {
  const dir = dirname(meta);
  const listed = (JSON.parse(readFileSync(meta, "utf8")).pages ?? []).filter((p) => !p.startsWith("---"));
  for (const page of listed) {
    if (![join(dir, `${page}.mdx`), join(dir, page, "meta.json")].some((p) => existsSync(p))) {
      problems.push(`${rel(meta)}: lists ${page}, which does not exist`);
    }
  }
  for (const name of readdirSync(dir)) {
    // A subfolder is a page group only when it has its own meta.json (docs/assets/ holds images, not pages).
    const group = statSync(join(dir, name)).isDirectory() && existsSync(join(dir, name, "meta.json"));
    const page = name.endsWith(".mdx") ? name.slice(0, -4) : group ? name : null;
    if (page && !listed.includes(page)) problems.push(`${rel(meta)}: does not list ${page}`);
  }
}
const index = join(repoRoot, "docs", "index.mdx");
if (existsSync(index) && !/\b(Available|Beta|In development|Planned)\b/.test(readFileSync(index, "utf8"))) {
  problems.push("docs/index.mdx: needs a status label (Available, Beta, In development, Planned)");
}

// 4. Examples carry no em dashes either.
for (const f of walk(join(repoRoot, "examples"), (p) => /\.(ts|py|md)$/.test(p))) {
  if (readFileSync(f, "utf8").includes("—")) problems.push(`${rel(f)}: contains an em dash`);
}

// 5. Both languages.
const exampleDirs = (lang) =>
  existsSync(join(repoRoot, "examples", lang))
    ? readdirSync(join(repoRoot, "examples", lang)).filter(
        (n) =>
          !n.startsWith(".") && n !== "node_modules" && statSync(join(repoRoot, "examples", lang, n)).isDirectory(),
      )
    : [];
const have = { ts: new Set(exampleDirs("ts")), python: new Set(exampleDirs("python")) };
for (const [lang, other] of [
  ["ts", "python"],
  ["python", "ts"],
]) {
  for (const name of have[lang]) {
    const twin = COUNTERPARTS[lang][name] ?? name;
    if (!have[other].has(twin))
      problems.push(`examples/${lang}/${name} has no ${other} counterpart (examples/${other}/${twin})`);
  }
}

if (problems.length) {
  fail(`docs FAILED (${snippets} snippets checked, ${skipped} skipped):`);
  for (const p of problems) fail(`  - ${p}`);
  process.exit(1);
}
log(`docs OK (${docs.length} files, ${snippets} snippets checked against examples, ${skipped} skipped)`);
