"""LangChain v1 / LangGraph adapter: a ``create_agent`` middleware, plus a reducer and helpers for custom graphs.

::

    from viewportai.context.langgraph import with_skills

    agent = create_agent(model, tools=[], middleware=[with_skills(skills)], checkpointer=checkpointer)
    await agent.ainvoke({"messages": [{"role": "user", "content": "Refund A-1001"}]}, config)

Loaded skills live in the private graph state key ``_skills`` (a ``SessionState``), kept out of the agent's input and
output, so they survive checkpoints per ``thread_id`` and the agent's input cannot set them. Graph state can still be
written from outside (``update_state``, a server's thread state endpoint), so every entry read back is checked against
the grant, and only model loads are restored unless you pass ``trust_state``: input triggers replay from the messages
and the router runs again over each call's user messages. Load ``manual`` skills from your own code each turn. The
per-conversation ``Session`` is rebuilt from that key and the messages on every model and tool call.
Needs ``pip install viewport-context[langgraph]``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
from typing import Annotated, Any, TypedDict, TypeVar, cast

try:
    from langchain.agents.middleware import AgentMiddleware
    from langchain.agents.middleware.types import ModelRequest, PrivateStateAttr
    from langchain_core.messages import AIMessage, BaseMessage, ToolMessage
    from langchain_core.tools import BaseTool, StructuredTool
    from langgraph.types import Command
except ImportError as err:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        'viewportai.context.langgraph needs LangChain v1 and LangGraph: pip install "viewport-context[langgraph]"'
    ) from err

from viewportai.core import Tool, ToolContext

__all__ = [
    "SKILLS_KEY",
    "ScriptedChatModel",
    "SkillsMiddleware",
    "core_tools",
    "scripted_model",
    "skills_delta",
    "skills_reducer",
    "skills_session",
    "with_skills",
]

SKILLS_KEY = "_skills"
"""The state key the middleware adds. Private (leading underscore, ``PrivateStateAttr``): LangChain keeps it out of the
agent's input and output schemas, so a client of a deployed graph can never write it (a forged ``skills`` input would
otherwise bind tools of skills the model may not load). It is still checkpointed with the thread."""

# Imported at runtime, not under TYPE_CHECKING: frameworks resolve the annotations of what this module hands them
# (LangChain middleware hooks, tools, the state schema), and Python 3.14 evaluates annotations lazily.
from collections.abc import Awaitable, Callable, Mapping, Sequence

from ._shapes import as_list, as_map
from .langgraph_testing import ScriptedChatModel, scripted_model
from .registry import SkillRegistry
from .session import Session, SessionState

_NATIVE = "viewportai.context.langgraph.call"


def skills_reducer(current: Mapping[str, Any] | None, update: Mapping[str, Any] | None) -> dict[str, Any]:
    """The reducer for the skills state (the middleware's ``_skills`` key, or a custom graph's ``skills`` field). A
    whole ``SessionState`` replaces the value; a change (``added``, ``removed``, ``called``) applies to the current
    value, so two ``load_skill`` calls in one step both land, and an eviction removes exactly what it evicted."""
    if update is None:
        return dict(current) if current else {"v": 1, "loaded": []}
    if "added" not in update:
        return dict(update)
    cur = current if current and current.get("v") == 1 else None
    removed = set(update.get("removed", ()))
    existing: list[dict[str, Any]] = list(cur["loaded"]) if cur else []
    loaded = [e for e in existing if e["name"] not in removed]
    have: set[str] = {e["name"] for e in loaded}
    added: list[dict[str, Any]] = list(update["added"])
    for e in added:
        if e["name"] not in have:
            loaded.append(e)
            have.add(e["name"])
    called = list(dict.fromkeys([*(cur.get("called", []) if cur else []), *update.get("called", ())]))
    registry = update.get("registry") or (cur.get("registry") if cur else None)
    out: dict[str, Any] = {"v": 1, "loaded": loaded}
    if registry is not None:
        out["registry"] = registry
    if called:
        out["called"] = called
    return out


class SkillsState(TypedDict, total=False):
    """The state fields the middleware adds."""

    _skills: Annotated[dict[str, Any], PrivateStateAttr, skills_reducer]


def skills_delta(before: Mapping[str, Any], session: Session) -> dict[str, Any] | None:
    """The change from ``before`` to the session's current state, for a reducer update. ``None`` when nothing
    changed. Custom graph nodes return ``{"skills": skills_delta(before, session)}``."""
    after = session.state
    was = {e["name"] for e in before.get("loaded", [])}
    now = {e["name"] for e in after["loaded"]}
    added = [e for e in after["loaded"] if e["name"] not in was]
    removed = [e["name"] for e in before.get("loaded", []) if e["name"] not in now]
    old_calls = set(before.get("called", []))
    called = [c for c in after.get("called", []) if c not in old_calls]
    if not added and not removed and not called:
        return None
    out: dict[str, Any] = {"added": added, "removed": removed}
    if called:
        out["called"] = called
    if "registry" in after:
        out["registry"] = after["registry"]
    return out


def _plain(m: object) -> object:
    """A LangChain message as the plain dict the transcript reader understands."""
    if isinstance(m, BaseMessage):
        out: dict[str, Any] = {"role": m.type, "content": m.content}
        if isinstance(m, AIMessage):
            out["tool_calls"] = [dict(c) for c in m.tool_calls]
        if isinstance(m, ToolMessage):
            out["tool_call_id"] = m.tool_call_id
        return out
    return m


def skills_session(registry: SkillRegistry, state: Mapping[str, Any], *, trust_state: bool = False) -> Session:
    """The conversation's session, from graph state: the persisted skills state, then the messages replayed on top
    (model loads are in the transcript). Use it in custom graph nodes. It reads the middleware's private ``_skills`` key
    when the state has one, and otherwise a custom graph's own ``skills`` field. Keep that field out of your graph's
    input schema: whatever can write it decides which skills are loaded. ``trust_state=True`` restores trigger and
    router loads from it; leave it off when clients can write thread state (see ``with_skills``), and with a router
    call ``await session.prepare(last_user_text)`` yourself."""
    return _session_from(registry, state, SKILLS_KEY if SKILLS_KEY in state else "skills", trust_state)


def _session_from(registry: SkillRegistry, state: Mapping[str, Any], key: str, trust_state: bool) -> Session:
    """The middleware's own path passes the private key only, never a public field a client might be able to write."""
    saved = as_map(state.get(key))
    messages = list(state.get("messages", []))
    return registry.session(
        state=_untrusted(registry, saved, trust_state) if saved is not None and saved.get("v") == 1 else None,
        messages=messages,
    )


def _untrusted(registry: SkillRegistry, saved: Mapping[str, Any], trust_state: bool) -> SessionState:
    """Graph state can be written from outside the graph (``update_state``, a server's thread state endpoint). Without
    ``trust_state`` only model loads are restored from it; everything else is re-derived from facts a forger cannot
    fake: input triggers replay from the messages, and the router runs again over the user messages (``_rederive``).
    A ``tool_called`` trigger load is not restored, so the tools it gates stay closed. Code loads (``via: manual``) are
    always checked as model loads: load ``manual`` skills from your own code each turn."""
    gated = {"manual"} if trust_state else {"manual", "trigger", "router"}
    loaded = [
        {**entry, "via": "model"} if entry.get("via") in gated else dict(entry)
        for entry in (as_map(e) or {} for e in as_list(saved.get("loaded")) or [])
    ]
    # `sent` only counts tokens and is recomputed when the messages replay, so untrusted state does not supply it.
    rest = dict(saved) if trust_state else {k: v for k, v in saved.items() if k != "sent"}
    return cast("SessionState", {**rest, "loaded": loaded})


async def _rederive(
    registry: SkillRegistry, session: Session, messages: Sequence[object], trust_state: bool
) -> Session:
    """Without ``trust_state``, router picks are not read from graph state: run the router again over every user
    message, in order (inputs are deduplicated, so each runs once per rebuilt session), so picks from earlier turns come
    back."""
    if trust_state or registry.options.router is None:
        return session
    for text in _human_texts(messages):
        await session.prepare(text)
    return session


def _call_session(
    registry: SkillRegistry, state: Mapping[str, Any], call_id: str | None, trust_state: bool = False
) -> Session:
    """The session a tool call runs in: graph state up to, not including, the AI message that made the call. Its
    siblings (parallel calls) apply their own updates through the reducer, and the call itself is the live one."""
    messages = list(state.get("messages", []))
    at = -1
    for i in range(len(messages) - 1, -1, -1):
        calls: list[Mapping[str, Any]] = getattr(messages[i], "tool_calls", None) or []
        if any(c.get("id") == call_id for c in calls):
            at = i
            break
    return _session_from(
        registry, {**state, "messages": messages[:at] if at >= 0 else messages}, SKILLS_KEY, trust_state
    )


async def _acall_session(
    registry: SkillRegistry, state: Mapping[str, Any], call_id: str | None, trust_state: bool
) -> Session:
    """``_call_session`` with the router run again over the user messages before the call (see ``_rederive``)."""
    session = _call_session(registry, state, call_id, trust_state)
    messages = list(state.get("messages", []))
    return await _rederive(registry, session, messages, trust_state)


def _last_human_text(messages: Sequence[object]) -> str | None:
    for m in reversed(messages):
        if _is_human(m):
            return _human_text(m)
    return None


def _human_texts(messages: Sequence[object]) -> list[str]:
    """Every user message's text, in order."""
    return [t for t in (_human_text(m) for m in messages if _is_human(m)) if t is not None]


def _is_human(m: object) -> bool:
    msg = as_map(m)
    kind = getattr(m, "type", None) or (msg.get("role") if msg is not None else None)
    return kind in ("human", "user")


def _human_text(m: object) -> str | None:
    msg = as_map(m)
    content = getattr(m, "content", None) if msg is None else msg.get("content")
    if isinstance(content, str):
        return content
    blocks = as_list(content)
    if blocks is not None:
        parts = [as_map(b) for b in blocks]
        text = "\n".join(str(p.get("text", "")) for p in parts if p is not None and p.get("type") == "text")
        return text or None
    return None


T = TypeVar("T")


def _run_sync(coro: Awaitable[T]) -> T:
    """Run a coroutine from sync code, in a worker thread when a loop is already running."""

    async def wrapper() -> T:
        return await coro

    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return asyncio.run(wrapper())
    with concurrent.futures.ThreadPoolExecutor(max_workers=1) as pool:
        return pool.submit(asyncio.run, wrapper()).result()


def core_tools(tools: Sequence[BaseTool]) -> list[Tool[Any]]:
    """Convert LangChain tools to core ``Tool`` values for ``load_skills``. The middleware registers the original
    tool (its schema and validation) and runs it through LangGraph's tool node, so it still receives its injected
    ``ToolRuntime``, state and config.

    ::

        skills = load_skills("skills", tools=core_tools([lookup_order, issue_refund]))
    """
    out: list[Tool[Any]] = []
    for t in tools:

        async def run(args: dict[str, Any], ctx: ToolContext, original: BaseTool = t) -> Any:
            native = ctx.attributes.get(_NATIVE)
            if native is not None:
                return await native()
            return await original.ainvoke(args)

        core: Tool[Any] = Tool(
            name=t.name,
            description=t.description,
            input_schema=t.get_input_jsonschema(),
            execute=run,
        )
        _ORIGINALS[id(core)] = (core, t)
        out.append(core)
    return out


_ORIGINALS: dict[int, tuple[Tool[Any], BaseTool]] = {}


def _original_of(tool: Tool[Any]) -> BaseTool | None:
    held = _ORIGINALS.get(id(tool))
    return held[1] if held is not None and held[0] is tool else None


def _registered_tool(tool: Tool[Any]) -> BaseTool:
    """The LangChain tool the agent registers for a core tool. Calls are intercepted by the middleware."""
    original = _original_of(tool)
    if original is not None:
        return original

    async def unreachable(**_kwargs: Any) -> str:
        raise RuntimeError(f"{tool.name} must be run through the viewport-context middleware")

    return StructuredTool(
        name=tool.name,
        description=tool.description or "",
        args_schema=dict(tool.input_schema),
        coroutine=unreachable,
    )


class SkillsMiddleware(AgentMiddleware):
    """The middleware ``with_skills`` returns."""

    state_schema = SkillsState  # type: ignore[assignment]

    def __init__(self, registry: SkillRegistry, name: str = "ViewportSkills", *, trust_state: bool = False) -> None:
        super().__init__()
        self.registry = registry
        self._trust_state = trust_state
        self._name = name
        template = registry.session()
        self._managed = {t.name for t in template.tools}
        self.tools = [
            _registered_tool(registry.tools[t.name]) if t.name in registry.tools else _builtin(t)
            for t in template.tools
        ]

    @property
    def name(self) -> str:
        return self._name

    # ---- before the agent: triggers and the router
    async def abefore_agent(self, state: Any, runtime: Any) -> dict[str, Any] | None:
        text = _last_human_text(state.get("messages", []))
        if text is None:
            return None
        session = _session_from(self.registry, state, SKILLS_KEY, self._trust_state)
        before = session.state
        await session.prepare(text)
        delta = skills_delta(cast("Mapping[str, Any]", before), session)
        return {SKILLS_KEY: delta} if delta else None

    def before_agent(self, state: Any, runtime: Any) -> dict[str, Any] | None:
        return _run_sync(self.abefore_agent(state, runtime))

    # ---- model calls: only bound tools, plus Context's system prompt
    def _shape(self, request: ModelRequest, session: Session) -> ModelRequest:
        prompt = session.prompt(None, messages=[_plain(m) for m in request.messages])
        order = {n: i for i, n in enumerate(prompt.tool_names)}

        def tool_name(t: object) -> str:
            mapping = as_map(t)
            return str(mapping.get("name", "")) if mapping is not None else str(getattr(t, "name", ""))

        others = [t for t in request.tools if tool_name(t) not in self._managed]
        ours = sorted((t for t in request.tools if tool_name(t) in order), key=lambda t: order[tool_name(t)])
        system = prompt.system
        existing = request.system_message.text if request.system_message is not None else ""
        text = existing if not system else (f"{existing}\n\n{system}" if existing else system)
        from langchain_core.messages import SystemMessage

        return request.override(
            tools=[*others, *ours], system_message=SystemMessage(content=text) if text else request.system_message
        )

    async def _model_session(self, request: ModelRequest) -> Session:
        state = as_map(request.state) or {}
        session = _session_from(self.registry, state, SKILLS_KEY, self._trust_state)
        return await _rederive(self.registry, session, list(state.get("messages", [])), self._trust_state)

    def wrap_model_call(self, request: ModelRequest, handler: Callable[[ModelRequest], Any]) -> Any:
        return handler(self._shape(request, _run_sync(self._model_session(request))))

    async def awrap_model_call(self, request: ModelRequest, handler: Callable[[ModelRequest], Awaitable[Any]]) -> Any:
        return await handler(self._shape(request, await self._model_session(request)))

    # ---- tool calls: dispatched through the conversation's session
    async def awrap_tool_call(self, request: Any, handler: Callable[[Any], Awaitable[Any]]) -> Any:
        call: Mapping[str, Any] = request.tool_call
        name = call["name"]
        if name not in self._managed:
            return await handler(request)
        call_id = call.get("id")
        state: Mapping[str, Any] = as_map(request.state) or {}
        session = await _acall_session(self.registry, state, call_id, self._trust_state)
        before = cast("Mapping[str, Any]", session.state)

        async def native() -> Any:
            return await handler(request)

        result = await session.dispatch(name, call.get("args") or {}, call_id=call_id, attributes={_NATIVE: native})
        value = result.value
        if isinstance(value, (ToolMessage, Command)):
            return value  # pyright: ignore[reportUnknownVariableType]  # Command is generic over LangGraph's own state type
        content = result.content
        message = ToolMessage(
            content=content, tool_call_id=call_id or "", name=name, status="success" if result.ok else "error"
        )
        delta = skills_delta(before, session)
        return Command(update={SKILLS_KEY: delta, "messages": [message]}) if delta else message

    def wrap_tool_call(self, request: Any, handler: Callable[[Any], Any]) -> Any:
        async def ahandler(r: Any) -> Any:
            return handler(r)

        return _run_sync(self.awrap_tool_call(request, ahandler))


def _builtin(t: Tool[Any]) -> BaseTool:
    async def unreachable(**_kwargs: Any) -> str:
        raise RuntimeError(f"{t.name} must be run through the viewport-context middleware")

    return StructuredTool(
        name=t.name, description=t.description or "", args_schema=dict(t.input_schema), coroutine=unreachable
    )


def with_skills(
    registry: SkillRegistry, *, name: str = "ViewportSkills", trust_state: bool = False
) -> SkillsMiddleware:
    """A LangChain v1 middleware that gives an agent skills:

    - registers ``load_skill`` and every registry tool (each call is checked by the conversation's session, so an
      unbound call is refused);
    - adds a ``skills`` state key (``skills_reducer``) that ``load_skill`` updates with a ``Command``;
    - runs triggers and the router on the user's input before the agent starts;
    - on every model call, shows only bound tools and appends Context's system prompt to yours.

    It composes with other middleware: it only removes unbound registry tools from the request, and keeps every other
    tool and your system prompt.

    ``trust_state=True`` restores trigger and router loads from graph state. Turn it on only when clients cannot write
    thread state (no thread state endpoint exposed to them): otherwise a forged ``_skills`` entry would open a gate. Off
    by default, input triggers replay from the messages, the router runs again over the user messages in every model
    and tool call, and a ``tool_called`` trigger load is not restored, so the tools it gates are not usable after its
    call.
    """
    return SkillsMiddleware(registry, name, trust_state=trust_state)
