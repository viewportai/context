from __future__ import annotations

import importlib
import sys
import types
from typing import Any

import pytest

from viewportai.context import ContextError, Skill, SkillRegistry, aload_skills, counter, counters, inline
from viewportai.context.testing import fixed_counter, word_counter
from viewportai.context.tokens.counter import memoized, resolve_counter

counter_mod = importlib.import_module("viewportai.context.tokens.counter")


def test_estimate_and_default_tool_counting() -> None:
    c = counters.estimate()
    assert c is counters.estimate()
    assert c.name == "estimate"
    assert repr(c) == "Estimate()"
    schema: Any = {"name": "t", "description": "D.", "input_schema": {"type": "object"}}
    assert counters.count_tool(c, schema) == c.count(counters.tool_text(schema)) + counters.TOOL_OVERHEAD
    assert counters.tool_text({"name": "t", "input_schema": {}}) == '{"description":"","input_schema":{},"name":"t"}'


def test_word_and_fixed_counters() -> None:
    w = word_counter()
    assert w.count("a b\tc\nd  e") == 5
    assert w.count("") == 0
    f = fixed_counter(7)
    assert f.count("x") == 7
    assert f.count("") == 0
    assert f.name == "fixed:7"
    assert counters.count_tool(f, {"name": "t", "input_schema": {}}) == 7


def test_memoized_counts_once_and_warm_clears() -> None:
    seen: list[str] = []

    class C:
        name = "c"

        def count(self, text: str) -> int:
            seen.append(text)
            return len(text)

    m = memoized(C(), max_entries=2)
    assert memoized(m) is m
    assert m.count("ab") == 2
    assert m.count("ab") == 2
    assert seen == ["ab"]
    m.count("c")
    m.count("d")  # evicts the oldest entry
    m.count("ab")
    assert seen.count("ab") == 2
    assert not hasattr(m, "warm")
    assert not hasattr(m, "count_tool")


async def test_memoized_passes_warm_and_count_tool() -> None:
    warmed: list[Any] = []

    class C:
        name = "c"

        def count(self, text: str) -> int:
            return 1

        def count_tool(self, tool: Any) -> int:
            return 9

        async def warm(self, texts: Any) -> None:
            warmed.append(list(texts))

    m: Any = memoized(C())
    m.count("x")
    await m.warm(["a"])
    assert warmed == [["a"]]
    assert m.count_tool({"name": "t", "input_schema": {}}) == 9


def test_registry_by_name() -> None:
    assert resolve_counter(None).name == "estimate"
    assert resolve_counter("estimate").name == "estimate"
    w = word_counter()
    assert resolve_counter(w) is w
    with pytest.raises(ContextError) as info:
        resolve_counter("estimat")
    assert info.value.code == "context.counter_unknown"
    assert 'Did you mean "estimate"' in str(info.value)

    @counter("chars")
    def chars(arg: str | None, clients: Any) -> Any:
        class Chars:
            name = f"chars:{arg}"

            def count(self, text: str) -> int:
                return len(text)

        return Chars()

    assert resolve_counter("chars:4").name == "chars:4"
    scoped = resolve_counter("mine", factories={"mine": lambda arg, clients: word_counter()})
    assert scoped.name == "words"
    counters.register_counter("chars2", chars)
    assert resolve_counter("chars2").name == "chars:None"
    counter_mod._FACTORIES.pop("chars")
    counter_mod._FACTORIES.pop("chars2")


def test_provider_names_need_models_and_clients() -> None:
    with pytest.raises(ContextError) as no_model:
        resolve_counter("anthropic")
    assert no_model.value.code == "context.counter_invalid"
    with pytest.raises(ContextError) as no_client:
        resolve_counter("openai:gpt-5")
    assert no_client.value.code == "context.counter_unavailable"
    with pytest.raises(ContextError):
        resolve_counter("gemini-local")


def no_total(**_kwargs: Any) -> Any:
    return Resp()


class Resp:
    def __init__(self, **kw: int) -> None:
        self.__dict__.update(kw)


async def test_provider_counters_with_fake_clients() -> None:
    calls: list[Any] = []

    class Messages:
        def count_tokens(self, model: str, messages: list[dict[str, str]]) -> Resp:
            calls.append((model, messages))
            return Resp(input_tokens=len(messages[0]["content"].split()) + 4)

    anthropic = types.SimpleNamespace(messages=Messages())

    class AsyncInputTokens:
        async def count(self, model: str, input: str) -> Resp:
            return Resp(input_tokens=len(input.split()) + 2)

    openai = types.SimpleNamespace(responses=types.SimpleNamespace(input_tokens=AsyncInputTokens()))

    class Models:
        def count_tokens(self, model: str, contents: str) -> Resp:
            return Resp(total_tokens=len(contents.split()) + 1)

    gemini = types.SimpleNamespace(models=Models())
    registry = await aload_skills(
        inline([Skill("a", "Does a thing.", "one two three")]),
        config=False,
        env={},
        counter="anthropic:claude-x",
        clients={"anthropic": anthropic},
    )
    assert registry.options.counter.name == "anthropic:claude-x"
    assert calls[0][0] == "claude-x"
    assert registry.options.counter.count("one two three") == 3
    for make, client in ((counters.openai, openai), (counters.gemini, gemini)):
        c: Any = make(client, "m")
        await c.warm(["alpha beta", "alpha beta", ""])
        assert c.count("alpha beta") == 2
        assert c.count("") == 0
    missing: Any = counters.anthropic(types.SimpleNamespace(messages=types.SimpleNamespace(count_tokens=no_total)), "m")
    with pytest.raises(ContextError):
        await missing.warm(["x"])
    sync: Any = counters.gemini(types.SimpleNamespace(models=types.SimpleNamespace(count_tokens=no_total)), "m")
    await sync.warm(["x"])  # total_tokens defaults to 0
    assert sync.count("x") == 0


def test_tiktoken_and_gemini_local_with_fake_modules(monkeypatch: pytest.MonkeyPatch) -> None:
    class Encoding:
        def encode(self, text: str, disallowed_special: Any = ()) -> list[int]:
            return list(range(len(text.split())))

    fake = types.ModuleType("tiktoken")
    fake.get_encoding = lambda name: Encoding()  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "tiktoken", fake)
    c = counters.tiktoken("o200k_base")
    assert c.name == "tiktoken:o200k_base"
    assert c.count("a b c") == 3
    assert c.count("") == 0
    assert resolve_counter("tiktoken").name == "tiktoken:o200k_base"
    monkeypatch.setitem(sys.modules, "tiktoken", None)
    with pytest.raises(ContextError) as info:
        counters.tiktoken()
    assert info.value.code == "context.counter_unavailable"

    class Tok:
        def __init__(self, model_name: str) -> None:
            self.model = model_name

        def count_tokens(self, text: str) -> Any:
            return Resp(total_tokens=len(text))

    genai = types.ModuleType("google.genai.local_tokenizer")
    genai.LocalTokenizer = Tok  # type: ignore[attr-defined]
    for name in ("google", "google.genai"):
        monkeypatch.setitem(sys.modules, name, types.ModuleType(name))
    monkeypatch.setitem(sys.modules, "google.genai.local_tokenizer", genai)
    g = counters.gemini_local("gemini-3")
    assert g.name == "gemini-local:gemini-3"
    assert g.count("abcd") == 4
    assert g.count("") == 0
    monkeypatch.setitem(sys.modules, "google.genai.local_tokenizer", None)
    with pytest.raises(ContextError):
        counters.gemini_local("x")


def test_registry_options_use_named_counter() -> None:
    r = SkillRegistry([Skill("a", "A.")], counter="estimate")
    assert r.options.counter.name == "estimate"
