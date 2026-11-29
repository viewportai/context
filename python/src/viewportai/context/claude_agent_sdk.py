"""Claude Agent SDK adapter (``claude-agent-sdk`` 0.2+). One conversation, one ``with_skills(...)``::

    from claude_agent_sdk import ClaudeAgentOptions, ClaudeSDKClient
    from viewportai.context.claude_agent_sdk import with_skills

    ctx = with_skills(skills)
    async with ClaudeSDKClient(ClaudeAgentOptions(**ctx.options)) as client:
        ctx.attach(client)
        await client.query("My order A-1001 arrived damaged.")

How binding works here: ``load_skill`` (and ``search_skills`` / ``read_skill_resource``) live on an in-process MCP
server named ``skills``. Each skill's tools live on their own server, ``skill-<name>``. ``attach()`` disables every
skill server the session has not loaded, and ``load_skill`` enables the servers of what it loads
(``toggle_mcp_server``), so Claude Code only offers loaded tools. A ``PreToolUse`` hook denies any call to a skill tool
that is not bound, and every handler runs through the session's guard, so binding holds even before ``attach()`` or
when a host pre-approves ``mcp__*`` tools. Other tools (Claude Code's own, your MCP servers) are never touched.

Needs ``pip install viewport-context[claude-agent-sdk]``.
"""

from __future__ import annotations

import asyncio
import contextlib
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

try:
    from claude_agent_sdk import HookMatcher, SdkMcpTool, create_sdk_mcp_server
except ImportError as err:  # pragma: no cover - exercised only without the extra
    raise ImportError(
        "viewportai.context.claude_agent_sdk needs the Claude Agent SDK: "
        'pip install "viewport-context[claude-agent-sdk]"'
    ) from err


from ._shapes import as_map
from .session import Session, SessionState, ToolResult
from .tools import skill_block

if TYPE_CHECKING:
    from collections.abc import Callable, Mapping

    from viewportai.core import Tool

    from .registry import SkillRegistry

__all__ = ["ClaudeSkills", "with_skills"]


@dataclass
class ClaudeSkills:
    """What ``with_skills`` returns."""

    session: Session
    """The conversation's session. Save ``ctx.session.state`` to resume later (``with_skills(skills, session=...)``)."""
    options: dict[str, Any]
    """Spread into ``ClaudeAgentOptions(**ctx.options)``: ``mcp_servers``, ``hooks`` and ``system_prompt``."""
    servers: dict[str, str]
    """Server name per skill (``skill-<name>``), for ``allowed_tools`` patterns or logs."""
    tools: dict[str, list[SdkMcpTool[Any]]] = field(default_factory=dict[str, list[SdkMcpTool[Any]]])
    """The MCP tools served by each server, so tests can call a handler directly."""
    _client: Any = None
    _enabled: dict[str, bool] = field(default_factory=dict[str, bool])
    _queue: list[tuple[str, bool]] = field(default_factory=list[tuple[str, bool]])
    _drain: asyncio.Task[None] | None = None

    def attach(self, client: Any) -> Any:
        """Hand the running client to the adapter: disables skill servers that are not loaded and lets ``load_skill``
        enable the servers it needs. Returns the client, so it wraps the construction."""
        self._client = client
        self.sync()
        return client

    async def refresh(self) -> None:
        """Re-sync server toggles after you load or unload skills from code (``ctx.session.load(...)``)."""
        self.sync()
        await self.settled()

    async def settled(self) -> None:
        """Settles once every server toggle requested so far has finished (useful in tests and before saving state)."""
        if self._drain is not None and not self._drain.done():
            await self._drain
        await self._run_queue()

    def sync(self) -> None:
        """Toggle each skill server to match the session, in order, skipping no-ops."""
        if self._client is None:
            return
        for skill, server in self.servers.items():
            want = self.session.has(skill)
            if self._enabled.get(server) == want:
                continue
            self._enabled[server] = want
            self._queue.append((server, want))
        if self._queue and (self._drain is None or self._drain.done()):
            try:
                self._drain = asyncio.get_running_loop().create_task(self._run_queue())
            except RuntimeError:
                self._drain = None  # no loop yet: the next settled() or refresh() runs the queue

    async def _run_queue(self) -> None:
        while self._queue:
            server, want = self._queue.pop(0)
            # a failed toggle must never break a tool call
            with contextlib.suppress(Exception):
                await self._client.toggle_mcp_server(server, want)


def _system_prompt(user: Any, system: str) -> Any:
    if not system:
        return user
    if user is None:
        return {"type": "preset", "preset": "claude_code", "append": system}
    if isinstance(user, str):
        return f"{user}\n\n{system}"
    preset = as_map(user)
    if preset is not None and preset.get("type") == "preset":
        append = preset.get("append")
        return {**preset, "append": f"{append}\n\n{system}" if append else system}
    raise TypeError("with_skills: system_prompt must be a string or a claude_code preset to append Context's prompt.")


def _session_for(registry: SkillRegistry, given: Session | SessionState | None) -> Session:
    if given is None:
        return registry.session()
    if isinstance(given, Session):
        # Any live session: it may carry per-session option overrides, so it is not tied to this exact registry object.
        return given
    return registry.session(state=given)


def _mcp_tool(t: Tool[Any], session: Session, sync: Callable[[], None]) -> SdkMcpTool[Any]:
    """A core tool as an SDK MCP tool whose handler is ``session.call``."""

    async def handler(args: dict[str, Any]) -> dict[str, Any]:
        before = set(session.loaded_names)
        r: ToolResult = await session.dispatch(t.name, args)
        added = [n for n in session.loaded_names if n not in before]
        if added or any(n not in session for n in before):
            # Any change to what is loaded (a load_skill, an eviction, a tool_called trigger) re-syncs the servers.
            # Claude Code builds no Context prompt per step and reports no message boundary, so open the next step here.
            # A same-message call is then held back only by the new tools' server being disabled until the toggle
            # below completes (not verified against the live SDK; see SECURITY.md).
            session.next_step()
            sync()
        # A trigger load has no load_skill result to carry its instructions, and Claude Code's system prompt is fixed
        # for the query, so they arrive in the result of the call that fired the trigger.
        instructions = [skill_block(session.registry.get(n)) for n in added] if r.load is None else []
        text = "\n\n".join([r.content, *instructions])
        out: dict[str, Any] = {"content": [{"type": "text", "text": text}]}
        if not r.ok:
            out["is_error"] = True
        return out

    return SdkMcpTool(name=t.name, description=t.description or "", input_schema=dict(t.input_schema), handler=handler)


def with_skills(
    registry: SkillRegistry,
    *,
    session: Session | SessionState | None = None,
    system_prompt: Any = None,
    hooks: Mapping[str, list[Any]] | None = None,
    server_name: str = "skills",
) -> ClaudeSkills:
    """Bind a registry to one Claude Agent SDK conversation. Create one per conversation: the returned options carry
    that conversation's session (the registry itself stays shared).

    ``system_prompt`` is yours; Context's prompt (catalog, ``always`` skills) is appended to it (default: the
    ``claude_code`` preset with Context's prompt appended). ``hooks`` are yours; Context's ``PreToolUse`` matcher is
    added after yours. ``server_name`` names the server that serves ``load_skill``.

    The ``PreToolUse`` hook judges only tools of the in-process servers this adapter registered. The Python SDK's
    hook input does not say where a tool came from (the TypeScript SDK reports ``mcp_server.source == "sdk"``), so the
    hook matches the exact ``mcp__<server>__`` prefix of those servers: a configured server that reuses one of these
    names would be judged too, so pick a ``server_name`` that nothing else uses.
    """
    sess = _session_for(registry, session)
    servers: dict[str, str] = {}
    # Only skills this session may load get a server: a skill outside `allow` is never registered with the SDK.
    for name in sess.granted:
        if registry.get(name).tools:
            servers[name] = f"skill-{name}"
    if server_name in servers.values():
        raise TypeError(f'with_skills: server_name "{server_name}" collides with a skill server. Pick another name.')

    ctx = ClaudeSkills(session=sess, options={}, servers=servers)
    # The always-on server: built-ins plus every ambient tool (callable from the start, even if a skill also binds it).
    ambient = set(registry.ambient)
    builtins = [
        t for t in sess.tools if t.name not in registry.tools or t.name in ambient or not registry.owners_of(t.name)
    ]
    mcp_servers: dict[str, Any] = {}
    ctx.tools[server_name] = [_mcp_tool(t, sess, ctx.sync) for t in builtins]
    mcp_servers[server_name] = create_sdk_mcp_server(server_name, tools=ctx.tools[server_name])
    by_name = {t.name: t for t in sess.tools}
    for skill, server in servers.items():
        ctx.tools[server] = [_mcp_tool(by_name[n], sess, ctx.sync) for n in registry.get(skill).tools]
        mcp_servers[server] = create_sdk_mcp_server(server, tools=ctx.tools[server])

    prefixes = {f"mcp__{server}__": skill for server, skill in ((s, k) for k, s in servers.items())}

    async def guard(input_: Any, tool_use_id: str | None, context: Any) -> dict[str, Any]:
        if input_.get("hook_event_name") != "PreToolUse":
            return {}
        full = str(input_.get("tool_name", ""))
        for prefix in prefixes:
            if full.startswith(prefix):
                tool = full[len(prefix) :]
                reason = sess.refusal(tool)
                if reason is None and sess.is_bound(tool):
                    return {}
                return {
                    "hookSpecificOutput": {
                        "hookEventName": "PreToolUse",
                        "permissionDecision": "deny",
                        "permissionDecisionReason": reason or f"{tool} cannot be used in this session.",
                    }
                }
        return {}

    merged: dict[str, list[Any]] = {k: list(v) for k, v in (hooks or {}).items()}
    matcher = HookMatcher(hooks=[guard])  # type: ignore[list-item]
    merged["PreToolUse"] = [*merged.get("PreToolUse", []), matcher]
    ctx.options.update(
        mcp_servers=mcp_servers,
        hooks=merged,
        system_prompt=_system_prompt(system_prompt, sess.prompt().system),
    )
    return ctx
