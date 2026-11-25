/**
 * The default token estimator.
 *
 * Deterministic, dependency free, integer arithmetic only, so TypeScript and Python return the same count for the
 * same text (pinned by spec/conformance/estimate). Text is split into runs by character class and each run is priced
 * in milli-tokens; the total is rounded up. Weights are calibrated by bench/calibrate.py and are part of the spec.
 */

export const WEIGHTS = Object.freeze({
  LETTER_RUN_BASE: 1000,
  LETTER_CHUNK: 8,
  LETTER_EXTRA: 1000,
  DIGITS_PER_TOKEN: 2,
  PUNCT_MILLI: 800,
  PUNCT_NEXT_MILLI: 200,
  SPACE_RUN_MILLI: 0,
  WS_RUN_MILLI: 300,
  WS_LONG_CHUNK: 8,
  OTHER_LETTER_MILLI: 350,
  CJK_MILLI: 700,
  SYMBOL_MILLI: 1500,
  MARGIN_PERMILLE: 1150,
  TOOL_OVERHEAD: 12,
});

const LETTER = 0;
const DIGIT = 1;
const SPACE = 2;
const WS = 3;
const PUNCT = 4;
const CJK = 5;
const OTHER_LETTER = 6;
const SYMBOL = 7;

function klass(cp: number): number {
  if (cp < 128) {
    if ((cp >= 97 && cp <= 122) || (cp >= 65 && cp <= 90)) return LETTER;
    if (cp >= 48 && cp <= 57) return DIGIT;
    if (cp === 32) return SPACE;
    if (cp >= 9 && cp <= 13) return WS;
    return PUNCT;
  }
  if (
    (cp >= 0x3040 && cp <= 0x30ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0x1100 && cp <= 0x11ff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  ) {
    return CJK;
  }
  if (cp === 0xa0 || cp === 0x2028 || cp === 0x2029 || (cp >= 0x2000 && cp <= 0x200a) || cp === 0x3000) return WS;
  if (cp >= 0x00c0 && cp <= 0x24ff && !(cp >= 0x2000 && cp <= 0x206f) && !(cp >= 0x2190 && cp <= 0x23ff)) {
    return OTHER_LETTER;
  }
  if ((cp >= 0x0080 && cp <= 0x00bf) || (cp >= 0x2000 && cp <= 0x206f)) return PUNCT;
  return SYMBOL;
}

function runCost(k: number, n: number): number {
  const w = WEIGHTS;
  switch (k) {
    case LETTER:
      return w.LETTER_RUN_BASE + Math.floor((n - 1) / w.LETTER_CHUNK) * w.LETTER_EXTRA;
    case DIGIT:
      return Math.floor((n + w.DIGITS_PER_TOKEN - 1) / w.DIGITS_PER_TOKEN) * 1000;
    case SPACE:
      return n === 1 ? w.SPACE_RUN_MILLI : w.WS_RUN_MILLI + Math.floor(n / w.WS_LONG_CHUNK) * 1000;
    case WS:
      return w.WS_RUN_MILLI + Math.floor(n / w.WS_LONG_CHUNK) * 1000;
    case PUNCT:
      return w.PUNCT_MILLI + (n - 1) * w.PUNCT_NEXT_MILLI;
    case CJK:
      return n * w.CJK_MILLI;
    case OTHER_LETTER:
      return n * w.OTHER_LETTER_MILLI;
    default:
      return n * w.SYMBOL_MILLI;
  }
}

/** Estimate the number of tokens in `text`. Empty text is 0 tokens. */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  let total = 0;
  let runClass = -1;
  let runLen = 0;
  for (const ch of text) {
    const k = klass(ch.codePointAt(0) as number);
    if (k === runClass) {
      runLen++;
      continue;
    }
    if (runLen > 0) total += runCost(runClass, runLen);
    runClass = k;
    runLen = 1;
  }
  total += runCost(runClass, runLen);
  // Safe integers: a 1 GiB text stays far below 2^53 milli-tokens times the margin.
  return Math.floor((total * WEIGHTS.MARGIN_PERMILLE + 999_999) / 1_000_000);
}
