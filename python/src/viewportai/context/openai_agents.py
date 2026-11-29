"""OpenAI Agents SDK adapter (``openai-agents`` 0.26+): ``with_skills(skills, agent)`` returns a clone of your agent
whose registry tools enable per turn as skills load.

::

    from viewportai.context.openai_agents import with_skills

    agent = with_skills(skills, Agent(name="support", instructions="You are support."))
    result = await Runner.run(agent, "My order A-1001 arrived damaged.", context=skills.session())

The clone is shared and stateless. The per-conversation ``Session`` is the run context (or whatever ``session_from``
finds in it), so keep passing the same session for every turn of one conversation and a new one per conversation.
Needs ``pip install viewport-context[openai-agents]``.
"""

from __future__ import annotations

import dataclasses
import inspect
import json
from typing import TYPE_CHECKING, Any

try:
    from agents import FunctionTool, Model, ModelResponse, RunConfig, RunContextWrapper, Usage
    from openai.types.responses import ResponseFunctionToolCall, ResponseOutputMessage, ResponseOutputText
except ImportError as err:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        'viewportai.context.openai_agents needs the OpenAI Agents SDK: pip install "viewport-context[openai-agents]"'
    ) from err

from viewportai.core import Tool, ToolContext

from ._shapes import as_map
from .registry import SkillRegistry
from .session import Session

if TYPE_CHECKING:
    from collections.abc import Callable, Sequence

    from .testing import Script

__all__ = ["ScriptedModel", "core_tools", "run_options", "scripted_model", "with_skills"]

_NATIVE = "viewportai.context.openai_agents.call"
_ORIGINALS: dict[int, tuple[Tool[Any], Any]] = {}


def run_options(skills: Session | SkillRegistry, *, tool_error_formatter: Callable[[Any], Any] | None = None) -> Any:
    """A ``RunConfig`` that makes a call to a tool of an unloaded skill a readable refusal instead of a crashed run.
    The runner omits disabled tools from the request, and by default a model call to one of them raises
    ``ModelBehaviorError``; with this config (``tool_not_found_behavior="return_error_to_model"``) the model gets
    Context's refusal ("issue_refund is not available. Load the refunds skill first.") and can
    recover. Every other tool error goes to your own ``tool_error_formatter`` when you pass one (it is composed, not
    replaced), else keeps the SDK's message. Pass the conversation's session (or a registry, for its default grant):
    the refusal names only skills the model may load in it, and a tool outside its grant gets the SDK's own not-found
    message, like a name that does not exist.

    ::

        await Runner.run(agent, input, context=session, run_config=run_options(session))
    """
    view = skills.session() if isinstance(skills, SkillRegistry) else skills

    def formatter(args: Any) -> Any:
        refusal = view.refusal(args.tool_name) if args.kind == "tool_not_found" else None
        if refusal is not None:
            return refusal
        if tool_error_formatter is not None:
            return tool_error_formatter(args)
        return str(args.default_message)

    return RunConfig(tool_not_found_behavior="return_error_to_model", tool_error_formatter=formatter)


def core_tools(tools: Sequence[Any]) -> list[Tool[Any]]:
    """Convert OpenAI Agents function tools to core ``Tool`` values for ``load_skills``. Each keeps its SDK
    definition: ``with_skills`` declares the original (its schema, strictness, approval rule and timeouts) and passes
    the tool context through to its ``on_invoke_tool``.

    ::

        skills = load_skills("skills", tools=core_tools([lookup_order, issue_refund]))
    """
    out: list[Tool[Any]] = []
    for native in tools:
        if not isinstance(native, FunctionTool):
            raise TypeError(f'core_tools: "{getattr(native, "name", native)}" is not a function tool.')

        async def run(args: dict[str, Any], ctx: ToolContext, native: Any = native) -> Any:
            given = ctx.attributes.get(_NATIVE)
            tool_ctx = given if given is not None else RunContextWrapper(None)
            return await native.on_invoke_tool(tool_ctx, json.dumps(args))

        core: Tool[Any] = Tool(
            name=native.name,
            description=native.description,
            input_schema=dict(native.params_json_schema),
            execute=run,
        )
        _ORIGINALS[id(core)] = (core, native)
        out.append(core)
    return out


def _non_strict(schema: dict[str, Any]) -> dict[str, Any]:
    """The SDK's non-strict JSON schema shape: an object schema with ``required`` and open ``additionalProperties``."""
    return {
        **schema,
        "type": "object",
        "properties": schema.get("properties", {}),
        "required": schema.get("required", []),
        "additionalProperties": schema.get("additionalProperties", True),
    }


def _declaration_order(registry: SkillRegistry, tools: Sequence[Tool[Any]]) -> list[Tool[Any]]:
    """The runner sends enabled tools in declaration order, so declare them the way Context orders them: built-ins
    and ambient tools first, then each skill's tools in the order the skill lists them (skills in registry order)."""
    rank: dict[str, int] = {}
    for name in registry.names:
        for t in registry.get(name).tools:
            rank.setdefault(t, len(rank))
    return sorted(tools, key=lambda t: rank.get(t.name, -1))


def with_skills(
    registry: SkillRegistry,
    agent: Any,
    *,
    session_from: Callable[[Any], Session] | None = None,
) -> Any:
    """A clone of ``agent`` with Context's tools and instructions. Never mutates ``agent``.

    - ``tools``: your agent's own tools (always enabled), then ``load_skill`` and every registry tool. Each registry
      tool is enabled only while a skill binding it is loaded (``is_enabled``, re-evaluated by the runner every
      turn), and every call runs through ``session.dispatch``, so the guard refuses an unbound call even if a model
      sends it anyway.
    - ``instructions``: your agent's instructions (string or callable), then Context's system prompt, rebuilt every
      turn.

    Routers and input triggers need the user's input: call ``await session.prepare(input)`` before ``Runner.run`` if
    your registry uses them. ``tool_called`` triggers fire on their own.
    """

    def session_of(rc: Any) -> Session:
        s = session_from(rc.context) if session_from is not None else rc.context
        if not isinstance(s, Session) or s.registry is not registry:
            raise TypeError(
                "with_skills: no Context session for this run. Pass `context=skills.session()` to Runner.run(), "
                "or `session_from` that returns a session of this registry."
            )
        return s

    template = registry.session()
    own = list(agent.tools or [])
    taken = {t.name for t in template.tools}
    for t in own:
        if getattr(t, "name", None) in taken:
            raise TypeError(f'with_skills: tool "{t.name}" is both on the agent and in the registry. Pass it once.')

    ours = [_context_tool(registry, t, session_of) for t in _declaration_order(registry, template.tools)]
    base = agent.instructions

    async def instructions(rc: Any, a: Any) -> Any:
        if callable(base):
            text = base(rc, a)
            if inspect.isawaitable(text):
                text = await text
        else:
            text = base
        system = session_of(rc).prompt().system
        if not system:
            return text
        return f"{text}\n\n{system}" if text else system

    return agent.clone(tools=[*own, *ours], instructions=instructions)


def _context_tool(registry: SkillRegistry, t: Tool[Any], session_of: Callable[[Any], Session]) -> Any:
    name = t.name
    held = _ORIGINALS.get(id(registry.tools[name])) if name in registry.tools else None
    original = held[1] if held is not None and held[0] is registry.tools[name] else None

    async def invoke(ctx: Any, text: str) -> Any:
        try:
            parsed: object = json.loads(text) if text else {}
        except ValueError:
            return f"Error: the arguments for {name} are not valid JSON."
        args: dict[str, Any] = dict(as_map(parsed) or {})
        session = session_of(ctx)
        r = await session.dispatch(name, args, call_id=getattr(ctx, "tool_call_id", None), attributes={_NATIVE: ctx})
        return r.value if r.ok and original is not None else r.content

    async def enabled(rc: Any, _agent: Any = None) -> bool:
        return session_of(rc).is_bound(name)

    if original is not None:
        return dataclasses.replace(original, on_invoke_tool=invoke, is_enabled=enabled)
    bindable = name in registry.tools
    return FunctionTool(
        name=name,
        description=t.description or "",
        params_json_schema=_non_strict(dict(t.input_schema)),
        on_invoke_tool=invoke,
        strict_json_schema=False,
        is_enabled=enabled if bindable else True,
    )


class ScriptedModel(Model):
    """An OpenAI Agents ``Model`` that replays a Context script."""

    def __init__(self, s: Script, tool_name: str = "load_skill") -> None:
        self._script = s
        self._tool_name = tool_name
        self._i = 0
        self.requests: list[dict[str, Any]] = []
        """Every request the runner sent: instructions, tools (only the enabled ones) and input."""
        self.tool_names: list[list[str]] = []
        """Tool names the model saw on each request."""

    async def get_response(
        self, system_instructions: Any, input: Any, model_settings: Any, tools: Any, *args: Any, **kwargs: Any
    ) -> Any:
        self.requests.append({"instructions": system_instructions, "tools": list(tools), "input": input})
        self.tool_names.append([getattr(t, "name", type(t).__name__) for t in tools])
        step = self._script.steps[self._i] if self._i < len(self._script.steps) else None
        self._i += 1
        if step is None or step.kind == "say":
            text = step.text if step is not None else ""
            output: list[Any] = [
                ResponseOutputMessage(
                    id=f"msg_{self._i}",
                    type="message",
                    role="assistant",
                    status="completed",
                    content=[ResponseOutputText(type="output_text", text=text, annotations=[])],
                )
            ]
        else:
            name, args_ = (self._tool_name, {"name": step.skill}) if step.kind == "load" else (step.tool, step.args)
            output = [
                ResponseFunctionToolCall(
                    type="function_call",
                    call_id=f"call_{self._i}",
                    name=name,
                    arguments=json.dumps(args_),
                    status="completed",
                )
            ]
        return ModelResponse(output=output, usage=Usage(), response_id=None)

    def stream_response(self, *args: Any, **kwargs: Any) -> Any:
        raise NotImplementedError("scripted_model: streaming is not scripted; use Runner.run without streaming.")


def scripted_model(s: Script, *, tool_name: str = "load_skill") -> ScriptedModel:
    """A scripted OpenAI Agents model: each model call plays the next step of a Context ``script()``, with no
    network and no key. ``tool_names[i]`` holds the tools the runner enabled for request ``i``.

    ::

        model = scripted_model(script(load("refunds"), call("lookup_order", order_id="A-1001"), say("Done")))
        agent = with_skills(skills, Agent(name="support", model=model))
        await Runner.run(agent, "Refund A-1001", context=skills.session())
        model.tool_names[1]  # ["load_skill", "lookup_order", "issue_refund"]
    """
    return ScriptedModel(s, tool_name)
