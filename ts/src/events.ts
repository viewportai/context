import type { ContextBudget } from "./config.js";
import { emit, type Sink } from "./core.js";

/** How a skill entered the session. An open string in core's trajectory schema; these are the values Context writes. */
export type Via = "always" | "model" | "router" | "trigger" | "requires" | "manual";

/** The outcome of one load attempt. */
export type LoadStatus = "loaded" | "already_loaded" | "over_budget" | "not_found" | "not_allowed";

/**
 * Core `SkillLoadEvent` (trajectory/v1). One per skill per load attempt: dependencies first (`via: "requires"`),
 * then the requested skill. `tokens` is what that skill added: its content as placed plus the schemas of the tools
 * it newly bound, so the events of one load sum to `LoadResult.tokens`.
 */
export interface SkillLoadEvent {
  readonly type: "skill_load";
  readonly skill: string;
  readonly tools: readonly string[];
  readonly tokens: number;
  readonly via: Via;
  readonly status: LoadStatus;
  readonly hash?: string;
  readonly evicted?: readonly string[];
}

/** Core `SkillUnloadEvent`. `reason` is `manual` (code), `evicted` (budget) or `dependency` (no longer required). */
export interface SkillUnloadEvent {
  readonly type: "skill_unload";
  readonly skill: string;
  readonly reason?: "evicted" | "manual" | "dependency";
}

/** Core `ContextAssemblyEvent`: one per `session.prompt()`. */
export interface ContextAssemblyEvent {
  readonly type: "context_assembly";
  readonly tokens: number;
  /** The ContextBudget that applied. */
  readonly budget?: ContextBudget;
  readonly sections?: ReadonlyArray<{ readonly id: string; readonly tokens: number }>;
  /** Ids from `prompt.dropped` (truncated, dropped or shortened sections and catalog entries). */
  readonly dropped?: readonly string[];
  /** `prompt.prefix.session`: the digest of everything cache-stable. */
  readonly cache_prefix_hash?: string;
}

/** Every event Context emits. */
export type ContextEvent = SkillLoadEvent | SkillUnloadEvent | ContextAssemblyEvent;

/**
 * A listener for Context events. The second argument carries the object that produced the event, for listeners
 * (like the `otel` subpath) that need more than the wire shape: the `Prompt` for `context_assembly`.
 *
 *     skills.configure({ onEvent: (e) => console.log(e.type) });
 */
export type ContextEventListener = (event: ContextEvent, detail: EventDetail) => void;

/** What produced an event. */
export interface EventDetail {
  /** The prompt, for `context_assembly`. Typed loosely to keep this module free of the prompt module. */
  readonly prompt?: unknown;
}

/** @internal Where a session sends events. */
export interface EventTarget {
  readonly sink: Sink | undefined;
  readonly onEvent: ContextEventListener | undefined;
}

/**
 * @internal Emit to the explicit sink (or every ambient sink in scope), then to the listener. Errors are not
 * swallowed (FOUNDATIONS 6): every receiver gets the event, then the first failure is rethrown, as core does.
 */
export function publish(target: EventTarget, event: ContextEvent, detail: EventDetail = {}): void {
  let failure: unknown;
  let failed = false;
  try {
    emit(event as never, target.sink === undefined ? {} : { sink: target.sink });
  } catch (err) {
    failure = err;
    failed = true;
  }
  if (target.onEvent) {
    try {
      target.onEvent(event, detail);
    } catch (err) {
      if (!failed) failure = err;
      failed = true;
    }
  }
  if (failed) throw failure;
}
