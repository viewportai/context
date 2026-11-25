"""Regenerate spec/conformance/estimate/vectors.json from the Python estimator.

Run only when the estimator weights change on purpose (a breaking change); both languages test against the file.
"""

import importlib.util
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location("e", ROOT / "python/src/viewportai/context/tokens/estimate.py")
assert spec and spec.loader
est = importlib.util.module_from_spec(spec)
spec.loader.exec_module(est)

edge = [
    "", " ", "a", "  ", "\n", "\r\n\r\n", "\t\tindent", "word", "internationalization", "1", "12", "123", "1234567",
    "A-1001", "$42.50", '{"a":1,"b":[true,null]}', "é", "naïve café", "Здравствуйте", "مرحبا", "नमस्ते",
    "日本語のテキスト", "中文", "한국어", "👍", "👩‍💻 ok", "😀😀😀", " nbsp", "— dash", "x" * 50,
    "a b c d e f g", "snake_case_name", "camelCaseName", "path/to/file.ts", "https://example.com/a?b=c",
    "\U0001F600", "\U00020000", "mixed 日本 text 123", "...!!!???", "`code`", "<skill name=\"x\">y</skill>",
]
samples = [json.loads(l)["text"] for l in (ROOT / "bench/corpus/calibration/samples.jsonl").read_text().splitlines() if l.strip()]
vectors = [{"text": t, "tokens": est.estimate_tokens(t)} for t in edge + samples]
out = ROOT / "spec/conformance/estimate/vectors.json"
out.write_text(json.dumps({"description": "Default estimator counts. Both languages must return exactly these.", "vectors": vectors}, ensure_ascii=False, indent=1) + "\n")
print(f"wrote {len(vectors)} vectors")
