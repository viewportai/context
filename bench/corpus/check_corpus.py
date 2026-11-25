# /// script
# requires-python = ">=3.10"
# dependencies = ["pyyaml>=6", "tiktoken>=0.8"]
# ///
"""Validate the benchmark corpus and print a short summary.

Run from the repo root:  uv run bench/corpus/check_corpus.py
Add --tokens to count o200k_base tokens of the tool schemas and skills.
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent
NAME_RE = re.compile(r"^[a-z0-9]+(-[a-z0-9]+)*$")
EM_DASH = "\u2014"
errors: list[str] = []


def err(msg: str) -> None:
    errors.append(msg)


def load_tools() -> dict[str, dict]:
    tools: dict[str, dict] = {}
    for f in sorted((ROOT / "tools").glob("*.json")):
        rec = json.loads(f.read_text())
        for key in ("server", "package", "version", "license", "source_url", "fetched_at", "tools"):
            if key not in rec:
                err(f"{f.name}: missing {key}")
        for t in rec["tools"]:
            cn = t.get("corpus_name")
            if not cn:
                err(f"{f.name}: tool {t.get('name')} has no corpus_name")
                continue
            if cn in tools:
                err(f"duplicate corpus_name {cn}")
            tools[cn] = {"server": rec["server"], **t}
    return tools


def split_frontmatter(text: str) -> tuple[dict, str]:
    if not text.startswith("---\n"):
        raise ValueError("no frontmatter")
    end = text.index("\n---\n", 4)
    return yaml.safe_load(text[4:end]), text[end + 5 :]


def load_skills(tools: dict[str, dict]) -> dict[str, dict]:
    skills: dict[str, dict] = {}
    for d in sorted((ROOT / "skills").iterdir()):
        if not d.is_dir():
            continue
        path = d / "SKILL.md"
        text = path.read_text()
        fm, body = split_frontmatter(text)
        name = fm.get("name")
        if name != d.name or not NAME_RE.match(name or ""):
            err(f"{d.name}: bad name {name!r}")
        extra = set(fm) - {"name", "description", "tools", "requires"}
        if extra:
            err(f"{d.name}: unexpected keys {sorted(extra)}")
        desc = fm.get("description") or ""
        if not desc or len(desc) > 300:
            err(f"{d.name}: description length {len(desc)}")
        for t in fm.get("tools") or []:
            if t not in tools:
                err(f"{d.name}: unknown tool {t}")
        words = len(body.split())
        if not 150 <= words <= 700:
            err(f"{d.name}: body has {words} words")
        if EM_DASH in text:
            err(f"{d.name}: contains an em dash")
        skills[name] = {**fm, "body": body, "words": words, "text": text}
    for s in skills.values():
        for r in s.get("requires") or []:
            if r not in skills:
                err(f"{s['name']}: requires unknown skill {r}")
    return skills


def closure(names: list[str], skills: dict[str, dict]) -> set[str]:
    out: set[str] = set()
    stack = list(names)
    while stack:
        n = stack.pop()
        if n in out or n not in skills:
            continue
        out.add(n)
        stack.extend(skills[n].get("requires") or [])
    return out


def check_tasks(tools: dict[str, dict], skills: dict[str, dict]) -> list[dict]:
    tasks = yaml.safe_load((ROOT / "tasks.yaml").read_text())["tasks"]
    ids = set()
    for t in tasks:
        tid = t["id"]
        if tid in ids:
            err(f"duplicate task id {tid}")
        ids.add(tid)
        if not 1 <= len(t["skills"]) <= 3:
            err(f"{tid}: {len(t['skills'])} skills")
        if not 1 <= len(t["tool_calls"]) <= 6:
            err(f"{tid}: {len(t['tool_calls'])} tool calls")
        for s in t["skills"]:
            if s not in skills:
                err(f"{tid}: unknown skill {s}")
        bound = {tool for s in closure(t["skills"], skills) for tool in skills[s].get("tools") or []}
        for c in t["tool_calls"]:
            if c not in tools:
                err(f"{tid}: unknown tool {c}")
            elif c not in bound:
                err(f"{tid}: tool {c} is not bound by its skills (or their requires)")
        if EM_DASH in t["input"]:
            err(f"{tid}: em dash in input")
    return tasks


def main() -> int:
    tools = load_tools()
    skills = load_skills(tools)
    tasks = check_tasks(tools, skills)
    covered = {t for s in skills.values() for t in s.get("tools") or []}
    unused_tools = sorted(set(tools) - covered)
    used_skills = {s for t in tasks for s in t["skills"]}
    samples = [json.loads(line) for line in (ROOT / "calibration" / "samples.jsonl").read_text().splitlines() if line]
    kinds: dict[str, int] = {}
    for s in samples:
        kinds[s["kind"]] = kinds.get(s["kind"], 0) + 1
    if len({s["id"] for s in samples}) != len(samples):
        err("duplicate calibration sample ids")
    servers = len(list((ROOT / "tools").glob("*.json")))
    print(f"servers {servers}, tools {len(tools)}, skills {len(skills)}, tasks {len(tasks)}, samples {len(samples)}")
    words = sorted(s["words"] for s in skills.values())
    print(f"skill body words: min {words[0]}, median {words[len(words) // 2]}, max {words[-1]}")
    print(f"tools not bound by any skill: {unused_tools or 'none'}")
    print(f"skills not used by any task: {sorted(set(skills) - used_skills) or 'none'}")
    print(f"calibration kinds: {kinds}")
    if "--tokens" in sys.argv:
        import tiktoken

        enc = tiktoken.get_encoding("o200k_base")
        schema_json = [
            json.dumps({k: tools[n][k] for k in ("name", "description", "inputSchema") if k in tools[n]})
            for n in tools
        ]
        print(f"o200k tokens, all tool schemas (name+description+inputSchema, compact JSON): "
              f"{sum(len(enc.encode(s)) for s in schema_json)}")
        print(f"o200k tokens, all SKILL.md files: {sum(len(enc.encode(s['text'])) for s in skills.values())}")
    for e in errors:
        print("ERROR", e)
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main())
