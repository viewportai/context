"""The google-genai renderer."""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from .shared import conversation, json_tool, provider_options

if TYPE_CHECKING:
    from ..prompt import Prompt

__all__ = ["render_gemini"]


def render_gemini(p: Prompt) -> dict[str, Any]:
    """google-genai fields: ``systemInstruction``, ``tools`` with ``functionDeclarations`` (raw JSON Schema via
    ``parametersJsonSchema``), and ``contents`` (``messages``, then the input as a user turn) when the prompt has
    either. Gemini has no deferral; unloaded tools are not declared. The keys are the camelCase wire names the
    ``google-genai`` config accepts.

    ::

        request = p.render("gemini")
        contents = request.pop("contents", None)
        client.models.generate_content(model=model, contents=contents, config=request)
    """
    declarations: list[dict[str, Any]] = []
    for t in p.tools:
        j = json_tool(t)
        declarations.append(
            {
                "name": j["name"],
                "description": j["description"],
                "parametersJsonSchema": j["input_schema"],
                **provider_options(j, "gemini"),
            }
        )
    contents = conversation(p, lambda text: {"role": "user", "parts": [{"text": text}]})
    out: dict[str, Any] = {}
    if p.system:
        out["systemInstruction"] = {"parts": [{"text": p.system}]}
    if declarations:
        out["tools"] = [{"functionDeclarations": declarations}]
    if contents is not None:
        out["contents"] = contents
    return out
