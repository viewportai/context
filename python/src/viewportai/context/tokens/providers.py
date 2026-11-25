"""Provider-backed token counters. Every SDK is imported lazily and every client is passed in, so this module never
needs an optional dependency at import time."""

from __future__ import annotations

import asyncio
import importlib
import inspect
from typing import TYPE_CHECKING, Any

from ..errors import ContextError
from .counter import CounterClients, TokenCounter, register_counter
from .estimate import estimate_tokens

if TYPE_CHECKING:
    from collections.abc import Awaitable, Callable, Sequence

__all__ = ["anthropic", "gemini", "gemini_local", "openai", "remote", "tiktoken"]

_BATCH = 8


class _Tiktoken:
    def __init__(self, encoding: str, enc: Any) -> None:  # noqa: ANN401 - a tiktoken Encoding
        self.name = f"tiktoken:{encoding}"
        self._enc = enc

    def count(self, text: str) -> int:
        if not text:
            return 0
        # Special-token strings in user text are counted as text, never rejected.
        return len(self._enc.encode(text, disallowed_special=()))


def tiktoken(encoding: str = "o200k_base") -> TokenCounter:
    """A local OpenAI tokenizer through the optional ``tiktoken`` package (``pip install viewport-context[tiktoken]``).
    Encodings: ``o200k_base`` (gpt-4o, gpt-4.1, gpt-5, o-series), ``cl100k_base``.

    ::

        skills = load_skills("skills", counter=counters.tiktoken("o200k_base"))
    """
    try:
        _tiktoken: Any = importlib.import_module("tiktoken")  # optional dependency
        enc: Any = _tiktoken.get_encoding(encoding)
    except Exception as err:
        raise ContextError(
            "context.counter_unavailable",
            f'The tiktoken:{encoding} counter needs the optional "tiktoken" package with encoding "{encoding}": '
            "pip install viewport-context[tiktoken]",
        ) from err
    return _Tiktoken(encoding, enc)


class _Remote:
    def __init__(self, name: str, count_one: Callable[[str], Awaitable[int] | int]) -> None:
        self.name = name
        self._count_one = count_one
        self._cache: dict[str, int] = {}
        self._framing: int | None = None

    def count(self, text: str) -> int:
        if not text:
            return 0
        hit = self._cache.get(text)
        return hit if hit is not None else estimate_tokens(text)

    async def _one(self, text: str) -> int:
        out = self._count_one(text)
        return int(await out) if inspect.isawaitable(out) else int(out)

    async def warm(self, texts: Sequence[str]) -> None:
        if self._framing is None:
            self._framing = max(0, await self._one("x") - 1)
        framing = self._framing
        todo = [t for t in dict.fromkeys(texts) if t and t not in self._cache]
        for i in range(0, len(todo), _BATCH):
            batch = todo[i : i + _BATCH]
            counts = await asyncio.gather(*(self._one(t) for t in batch))
            for t, n in zip(batch, counts, strict=True):
                self._cache[t] = max(0, n - framing)


def remote(name: str, count_one: Callable[[str], Awaitable[int] | int]) -> TokenCounter:
    """A counter backed by an endpoint. ``prompt()`` is synchronous, so ``warm()`` (awaited by ``aload_skills``)
    counts every stable text up front, eight requests at a time; texts it has not seen (per-turn extras) fall back
    to the estimator. The fixed per-request framing is measured once (``count("x") - 1``) and subtracted.

    ::

        mine = counters.remote("mine", lambda text: api.count(text))
    """
    return _Remote(name, count_one)


def anthropic(client: Any, model: str) -> TokenCounter:  # noqa: ANN401 - the official SDK client, sync or async
    """Anthropic ``messages.count_tokens`` (free endpoint, separate rate limit).

    ::

        counters.anthropic(Anthropic(), "claude-sonnet-4-5")
    """

    def one(text: str) -> Awaitable[int] | int:
        out = client.messages.count_tokens(model=model, messages=[{"role": "user", "content": text}])
        return _field(out, "input_tokens")

    return remote(f"anthropic:{model}", one)


def openai(client: Any, model: str) -> TokenCounter:  # noqa: ANN401 - the official SDK client, sync or async
    """OpenAI ``responses.input_tokens.count``.

    ::

        counters.openai(OpenAI(), "gpt-5")
    """

    def one(text: str) -> Awaitable[int] | int:
        out = client.responses.input_tokens.count(model=model, input=text)
        return _field(out, "input_tokens")

    return remote(f"openai:{model}", one)


def gemini(client: Any, model: str) -> TokenCounter:  # noqa: ANN401 - the official SDK client, sync or async
    """Gemini ``models.count_tokens``.

    ::

        counters.gemini(genai.Client(), "gemini-3-pro")
    """

    def one(text: str) -> Awaitable[int] | int:
        out = client.models.count_tokens(model=model, contents=text)
        return _field(out, "total_tokens", default=0)

    return remote(f"gemini:{model}", one)


def _field(out: Any, name: str, default: int | None = None) -> Awaitable[int] | int:  # noqa: ANN401 - SDK response
    """Read an integer field from an SDK response, or from the awaited response of an async client."""
    if inspect.isawaitable(out):

        async def later() -> int:
            return _field_of(await out, name, default)

        return later()
    return _field_of(out, name, default)


def _field_of(out: Any, name: str, default: int | None) -> int:  # noqa: ANN401 - SDK response
    value = getattr(out, name, None)
    if value is None:
        if default is None:
            raise ContextError("context.counter_unavailable", f"The counting response has no {name}.")
        return default
    return int(value)


class _GeminiLocal:
    def __init__(self, model: str, tokenizer: Any) -> None:  # noqa: ANN401 - a google-genai LocalTokenizer
        self.name = f"gemini-local:{model}"
        self._tokenizer = tokenizer

    def count(self, text: str) -> int:
        if not text:
            return 0
        return int(self._tokenizer.count_tokens(text).total_tokens)


def gemini_local(model: str) -> TokenCounter:
    """A local Gemini tokenizer (``google.genai.local_tokenizer.LocalTokenizer``, experimental upstream)."""
    try:
        local: Any = importlib.import_module("google.genai.local_tokenizer")  # optional dependency
        tokenizer: Any = local.LocalTokenizer(model_name=model)
    except Exception as err:
        raise ContextError(
            "context.counter_unavailable",
            f'The gemini-local:{model} counter needs the optional "google-genai" package: '
            "pip install viewport-context[gemini]",
        ) from err
    return _GeminiLocal(model, tokenizer)


def _need_model(provider: str, arg: str | None) -> str:
    if not arg:
        raise ContextError("context.counter_invalid", f'The {provider} counter needs a model: "{provider}:<model>".')
    return arg


def _need_client(clients: CounterClients, provider: str, model: str) -> Any:  # noqa: ANN401 - an SDK client
    client = clients.get(provider)
    if client is None:
        raise ContextError(
            "context.counter_unavailable",
            f'The counter "{provider}:{model}" needs a {provider} client: pass clients={{"{provider}": client}} '
            "to load_skills.",
        )
    return client


def _register() -> None:
    register_counter("tiktoken", lambda arg, _c: tiktoken(arg or "o200k_base"))
    register_counter("gemini-local", lambda arg, _c: gemini_local(_need_model("gemini-local", arg)))
    for provider, make in (("anthropic", anthropic), ("openai", openai), ("gemini", gemini)):

        def factory(
            arg: str | None,
            clients: CounterClients,
            provider: str = provider,
            make: Callable[[Any, str], TokenCounter] = make,
        ) -> TokenCounter:
            model = _need_model(provider, arg)
            return make(_need_client(clients, provider, model), model)

        register_counter(provider, factory)


_register()
