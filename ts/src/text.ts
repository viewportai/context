/**
 * Text rules shared by parsing, assembly and truncation. Each is defined on code points and ASCII whitespace only,
 * so Python produces the same bytes (JS `\s` and `trim()` and Python `str.strip()` disagree on Unicode spaces).
 */
import { fmt } from "./errors.js";

const ASCII_WS = new Set([" ", "\t", "\n", "\r"]);

/** Strip leading and trailing ASCII whitespace (space, tab, LF, CR). */
export function trimAscii(text: string): string {
  let start = 0;
  while (start < text.length && ASCII_WS.has(text[start] as string)) start++;
  return trimEndAscii(text.slice(start));
}

/** Strip trailing ASCII whitespace (space, tab, LF, CR). */
export function trimEndAscii(text: string): string {
  let end = text.length;
  while (end > 0 && ASCII_WS.has(text[end - 1] as string)) end--;
  return text.slice(0, end);
}

/** LF line endings, no trailing spaces or tabs on any line, no leading or trailing blank lines. */
export function normalizeText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.replace(/[ \t]+$/, ""))
    .join("\n")
    .replace(/^\n+|\n+$/g, "");
}

/**
 * The first sentence of a description: up to and including the first `.`, `!` or `?` that is followed by an ASCII
 * whitespace character or ends the text. The whole text when there is none.
 */
export function firstSentence(text: string): string {
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if ((c === "." || c === "!" || c === "?") && (i + 1 === text.length || ASCII_WS.has(text[i + 1] as string))) {
      return text.slice(0, i + 1);
    }
  }
  return text;
}

/** Tokens kept free for the `[truncated N tokens]` marker. */
export const MARKER_RESERVE = 12;

/**
 * Cut `text` to at most about `cap` tokens at a paragraph boundary, ending with `[truncated N tokens]`.
 * Text within the cap is returned unchanged. Defined on code points:
 * 1. `keep` is the largest prefix length (binary search, `mid = ceil((lo + hi) / 2)`) whose count is at most
 *    `cap - MARKER_RESERVE`.
 * 2. Cut at the start of the last `\n\n` lying entirely inside that prefix, unless that is before `keep / 2`.
 * 3. Strip trailing ASCII whitespace from the kept prefix; N = count(text) - count(kept).
 */
export function truncateText(text: string, cap: number, count: (t: string) => number): string {
  const total = count(text);
  if (total <= cap) return text;
  const cps = Array.from(text);
  const room = cap - MARKER_RESERVE;
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (count(cps.slice(0, mid).join("")) <= room) lo = mid;
    else hi = mid - 1;
  }
  let cut = lo;
  for (let i = lo - 2; i >= 0; i--) {
    if (cps[i] === "\n" && cps[i + 1] === "\n") {
      if (i * 2 >= lo) cut = i;
      break;
    }
  }
  const kept = trimEndAscii(cps.slice(0, cut).join(""));
  const marker = `[truncated ${fmt(total - count(kept))} tokens]`;
  return kept ? `${kept}\n\n${marker}` : marker;
}
