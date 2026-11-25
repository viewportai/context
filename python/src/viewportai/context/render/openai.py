"""The OpenAI renderer (Responses API and Chat Completions)."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any, Literal

from .shared import conversation, json_tool, provider_options

if TYPE_CHECKING:
    from ..prompt import Prompt

__all__ = ["openai_expose", "render_openai"]

Expose = Literal["auto", "bound", "deferred", "allowed"]


def openai_expose(p: Prompt, override: Expose | None = None) -> Literal["bound", "allowed"]:
    """Resolve the effective exposure for OpenAI: ``bound`` or ``allowed``."""
    return "allowed" if (override or p.expose) == "allowed" else "bound"


def render_openai(
    p: Prompt,
    *,
    api: Literal["responses", "chat"] = "responses",
    expose: Expose | None = None,
    cache_key: bool = False,
) -> dict[str, Any]:
    """Responses API fields (``instructions``, ``tools``, optional ``tool_choice``, ``prompt_cache_key`` and
    ``input``), or Chat Completions fields (``messages`` with one system message first, ``tools``, optional
    ``tool_choice``). Under ``expose="allowed"`` every bindable tool is declared in a stable order and ``tool_choice``
    restricts to the bound ones, so the cached prefix survives skill loads. ``cache_key=True`` sets
    ``prompt_cache_key`` to the first 32 hex digits of the static prefix digest.

    ::

        client.responses.create(model=model, **p.render("openai"))
    """
    mode = openai_expose(p, expose)
    # Under `allowed` the declared array must not change as skills load: tools callable from the cached prefix in
    # prompt order, then every other bindable tool sorted by name (bound or not; tool_choice restricts).
    stable = set(p.stable_tool_names)
    if mode == "allowed":
        rest = sorted([*(t for t in p.tools if t.name not in stable), *p.deferred_tools], key=lambda t: t.name)
        declared = [*(t for t in p.tools if t.name in stable), *rest]
    else:
        declared = list(p.tools)
    tools: list[dict[str, Any]] = []
    for t in declared:
        j = json_tool(t)
        extra = provider_options(j, "openai")
        if api == "responses":
            tools.append(
                {
                    "type": "function",
                    "name": j["name"],
                    "description": j["description"],
                    "parameters": j["input_schema"],
                    **extra,
                }
            )
        else:
            tools.append(
                {
                    "type": "function",
                    "function": {
                        "name": j["name"],
                        "description": j["description"],
                        "parameters": j["input_schema"],
                        **extra,
                    },
                }
            )
    turns = conversation(p, lambda content: {"role": "user", "content": content})
    out: dict[str, Any] = {}
    if api == "responses":
        out["instructions"] = p.system
        if turns is not None:
            out["input"] = turns
    else:
        out["messages"] = [*([{"role": "system", "content": p.system}] if p.system else []), *(turns or [])]
    out["tools"] = tools
    if mode == "allowed" and p.deferred_tools:
        if api == "responses":
            out["tool_choice"] = {
                "type": "allowed_tools",
                "mode": "auto",
                "tools": [{"type": "function", "name": n} for n in p.tool_names],
            }
        else:
            out["tool_choice"] = {
                "type": "allowed_tools",
                "allowed_tools": {
                    "mode": "auto",
                    "tools": [{"type": "function", "function": {"name": n}} for n in p.tool_names],
                },
            }
    if cache_key:
        out["prompt_cache_key"] = p.prefix.static.removeprefix("sha256:")[:32]
    return out
