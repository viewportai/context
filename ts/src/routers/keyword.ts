import type { Skill } from "../skill.js";
import type { Router } from "./router.js";

export interface KeywordRouterOptions {
  /** Most skills to pick. Default 2. */
  topK?: number;
  /** Minimum BM25 score to pick a skill. Default 1.0. */
  minScore?: number;
}

/** Deterministic, offline BM25 over each skill's name and description. */
export function keywordRouter(options: KeywordRouterOptions = {}): Router {
  const topK = options.topK ?? 2;
  const minScore = options.minScore ?? 1;
  return {
    name: "keyword",
    route(input, candidates) {
      return rank(input, candidates)
        .filter((r) => r.score >= minScore)
        .slice(0, topK)
        .map((r) => r.name);
    },
  };
}

const STOP = new Set(
  "a an and are as at be by for from has have i in is it me my of on or our please the this to use want we what when with you your".split(
    " ",
  ),
);

export function terms(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !STOP.has(t)).map(stem);
}

function stem(t: string): string {
  // Tiny, deterministic suffix stripping. Identical in Python.
  for (const suffix of ["ing", "ed", "es", "s"]) {
    if (t.length > suffix.length + 2 && t.endsWith(suffix)) return t.slice(0, -suffix.length);
  }
  return t;
}

/** BM25 (k1 = 1.2, b = 0.75) ranking, ties broken by name. */
export function rank(query: string, skills: readonly Skill[]): Array<{ name: string; score: number }> {
  const q = [...new Set(terms(query))];
  const docs = skills.map((s) => ({ name: s.name, terms: terms(`${s.name.replace(/-/g, " ")} ${s.description}`) }));
  const n = docs.length;
  if (n === 0 || q.length === 0) return [];
  const avg = docs.reduce((a, d) => a + d.terms.length, 0) / n;
  const df = new Map<string, number>();
  for (const d of docs) for (const t of new Set(d.terms)) df.set(t, (df.get(t) ?? 0) + 1);
  const k1 = 1.2;
  const b = 0.75;
  return docs
    .map((d) => {
      let score = 0;
      for (const t of q) {
        const f = d.terms.filter((x) => x === t).length;
        if (f === 0) continue;
        const idf = Math.log(1 + (n - (df.get(t) ?? 0) + 0.5) / ((df.get(t) ?? 0) + 0.5));
        score += (idf * (f * (k1 + 1))) / (f + k1 * (1 - b + (b * d.terms.length) / avg));
      }
      return { name: d.name, score: Math.round(score * 1e6) / 1e6 };
    })
    .filter((r) => r.score > 0)
    .sort((x, y) => y.score - x.score || (x.name < y.name ? -1 : 1));
}
