"""The default token estimator.

Deterministic, dependency free, integer arithmetic only, so Python and TypeScript return the same count for the same
text (pinned by spec/conformance/estimate). The text is split into runs by character class and each run is priced in
milli-tokens; the total is rounded up. Weights are calibrated by bench/calibrate.py against real tokenizers and are
part of the spec: changing one is a breaking change to the conformance vectors.
"""

from __future__ import annotations

from typing import Final

# Calibrated weights (milli-tokens). See bench/calibrate.py and bench/CALIBRATION.md.
LETTER_RUN_BASE: Final = 1000  # first chunk of an ASCII letter run
LETTER_CHUNK: Final = 8  # letters per token after the first chunk
LETTER_EXTRA: Final = 1000  # cost per extra chunk
DIGITS_PER_TOKEN: Final = 2
PUNCT_MILLI: Final = 800  # first character of a punctuation run
PUNCT_NEXT_MILLI: Final = 200  # each further character in the same run (merges like '":"')
SPACE_RUN_MILLI: Final = 0  # a single space (merges into the next word)
WS_RUN_MILLI: Final = 300  # any other whitespace run (newlines, indentation)
WS_LONG_CHUNK: Final = 8  # extra token per this many whitespace chars
OTHER_LETTER_MILLI: Final = 350  # per non-ASCII letter outside CJK (Latin-1, Cyrillic, Arabic, ...)
CJK_MILLI: Final = 700  # per Han, kana or Hangul character
SYMBOL_MILLI: Final = 1500  # per emoji or other non-ASCII symbol
MARGIN_PERMILLE: Final = 1150  # final safety margin (x1.15)
TOOL_OVERHEAD: Final = 12  # tokens added per tool definition for provider framing

_LETTER, _DIGIT, _SPACE, _WS, _PUNCT, _CJK, _OTHER_LETTER, _SYMBOL = range(8)


def _klass(cp: int) -> int:
    if cp < 128:
        if 97 <= cp <= 122 or 65 <= cp <= 90:
            return _LETTER
        if 48 <= cp <= 57:
            return _DIGIT
        if cp == 32:
            return _SPACE
        if cp in (9, 10, 11, 12, 13):
            return _WS
        return _PUNCT
    if (
        0x3040 <= cp <= 0x30FF  # hiragana, katakana
        or 0x3400 <= cp <= 0x4DBF  # CJK ext A
        or 0x4E00 <= cp <= 0x9FFF  # CJK unified
        or 0xAC00 <= cp <= 0xD7AF  # Hangul syllables
        or 0x1100 <= cp <= 0x11FF  # Hangul jamo
        or 0xF900 <= cp <= 0xFAFF  # CJK compatibility
        or 0x20000 <= cp <= 0x2FA1F  # CJK ext B and beyond
    ):
        return _CJK
    if cp in (0xA0, 0x2028, 0x2029) or 0x2000 <= cp <= 0x200A or cp == 0x3000:
        return _WS
    if 0x00C0 <= cp <= 0x24FF and not (0x2000 <= cp <= 0x206F) and not (0x2190 <= cp <= 0x23FF):
        return _OTHER_LETTER  # Latin ext, Greek, Cyrillic, Armenian, Hebrew, Arabic, Indic, ...
    if 0x0080 <= cp <= 0x00BF or 0x2000 <= cp <= 0x206F:
        return _PUNCT  # Latin-1 punctuation, general punctuation (dashes, quotes)
    return _SYMBOL


def _run_cost(klass: int, n: int) -> int:
    if klass == _LETTER:
        return LETTER_RUN_BASE + ((n - 1) // LETTER_CHUNK) * LETTER_EXTRA
    if klass == _DIGIT:
        return ((n + DIGITS_PER_TOKEN - 1) // DIGITS_PER_TOKEN) * 1000
    if klass == _SPACE:
        return SPACE_RUN_MILLI if n == 1 else WS_RUN_MILLI + (n // WS_LONG_CHUNK) * 1000
    if klass == _WS:
        return WS_RUN_MILLI + (n // WS_LONG_CHUNK) * 1000
    if klass == _PUNCT:
        return PUNCT_MILLI + (n - 1) * PUNCT_NEXT_MILLI
    if klass == _CJK:
        return n * CJK_MILLI
    if klass == _OTHER_LETTER:
        return n * OTHER_LETTER_MILLI
    return n * SYMBOL_MILLI


def estimate_tokens(text: str) -> int:
    """Estimate the number of tokens in `text`. Empty text is 0 tokens."""
    if not text:
        return 0
    total = 0
    run_class = -1
    run_len = 0
    for ch in text:
        k = _klass(ord(ch))
        if k == run_class:
            run_len += 1
            continue
        if run_len:
            total += _run_cost(run_class, run_len)
        run_class, run_len = k, 1
    total += _run_cost(run_class, run_len)
    return (total * MARGIN_PERMILLE + 999_999) // 1_000_000
