/**
 * OpenTelemetry spans for Viewport Context (DESIGN 7). API only: `@opentelemetry/api` is an optional peer, and
 * without it (or without an SDK registered) every span is a no-op. No SDK or exporter is ever installed by us.
 *
 *     import { withOtel } from "@viewportai/context/otel";
 *     const skills = withOtel(await loadSkills("skills", { tools }));
 *
 * Spans (each opened and closed at the moment the event happens, as a child of the active span, so a load made
 * inside a framework's `execute_tool` span nests under it):
 * - `viewport.context.assemble`: `viewport.context.tokens`, `viewport.context.budget.tokens`,
 *   `viewport.context.over_budget`, `viewport.context.skills`, `viewport.context.dropped`,
 *   `viewport.context.prefix.static`.
 * - `viewport.context.skill.load`: `viewport.context.skill`, `viewport.context.skill.via`,
 *   `viewport.context.skill.tokens`, `viewport.context.load.status`; status ERROR when the load did not happen.
 * - `viewport.context.skill.unload`: `viewport.context.skill`, `viewport.context.unload.reason`.
 */
import type { ContextEvent, ContextEventListener, EventDetail, Prompt, SkillRegistry } from "../index.js";

/** The slice of an OpenTelemetry `Tracer` this module uses. */
export interface OtelTracer {
  startSpan(name: string, options?: { attributes?: Record<string, OtelAttribute> }): OtelSpan;
}

/** The slice of an OpenTelemetry `Span` this module uses. */
export interface OtelSpan {
  setStatus(status: { code: number; message?: string }): unknown;
  end(): void;
}

/** An OpenTelemetry attribute value. */
export type OtelAttribute = string | number | boolean | string[];

/** Options for `withOtel` and `otelListener`. */
export interface OtelOptions {
  /** Default: `trace.getTracer("@viewportai/context")` from `@opentelemetry/api`, or no spans when it is absent. */
  tracer?: OtelTracer;
}

const SPAN_STATUS_ERROR = 2; // SpanStatusCode.ERROR

const api = (await import(/* @vite-ignore */ "@opentelemetry/api").catch(() => undefined)) as
  | { trace: { getTracer(name: string): OtelTracer } }
  | undefined;

/**
 * An event listener that turns Context events into spans.
 *
 *     skills.configure({ onEvent: otelListener({ tracer }) });
 */
export function otelListener(options: OtelOptions = {}): ContextEventListener {
  const tracer = options.tracer ?? api?.trace.getTracer("@viewportai/context");
  return (event: ContextEvent, detail: EventDetail) => {
    if (!tracer) return;
    const [name, attributes, failed] = spanOf(event, detail.prompt as Prompt | undefined);
    const span = tracer.startSpan(name, { attributes });
    if (failed) span.setStatus({ code: SPAN_STATUS_ERROR, message: failed });
    span.end();
  };
}

/**
 * The same registry with spans for every prompt and load, composed with any `onEvent` it already has.
 *
 *     const traced = withOtel(skills, { tracer: trace.getTracer("my-agent") });
 */
export function withOtel(registry: SkillRegistry, options: OtelOptions = {}): SkillRegistry {
  const listener = otelListener(options);
  const previous = registry.options.onEvent;
  return registry.configure({
    onEvent: previous
      ? (event, detail) => {
          previous(event, detail);
          listener(event, detail);
        }
      : listener,
  });
}

function spanOf(
  event: ContextEvent,
  prompt: Prompt | undefined,
): [string, Record<string, OtelAttribute>, string | undefined] {
  switch (event.type) {
    case "context_assembly": {
      const attributes: Record<string, OtelAttribute> = {
        "viewport.context.tokens": event.tokens,
        "viewport.context.skills": (event.sections ?? [])
          .filter((s) => s.id.startsWith("skill:"))
          .map((s) => s.id.slice(6)),
        "viewport.context.dropped": [...(event.dropped ?? [])],
      };
      if (event.budget?.input_tokens !== undefined)
        attributes["viewport.context.budget.tokens"] = event.budget.input_tokens;
      if (prompt) {
        attributes["viewport.context.over_budget"] = !prompt.budget.ok;
        attributes["viewport.context.prefix.static"] = prompt.prefix.static;
      }
      return ["viewport.context.assemble", attributes, undefined];
    }
    case "skill_load":
      return [
        "viewport.context.skill.load",
        {
          "viewport.context.skill": event.skill,
          "viewport.context.skill.via": event.via,
          "viewport.context.skill.tokens": event.tokens,
          "viewport.context.load.status": event.status,
        },
        event.status === "loaded" || event.status === "already_loaded" ? undefined : event.status,
      ];
    case "skill_unload":
      return [
        "viewport.context.skill.unload",
        {
          "viewport.context.skill": event.skill,
          ...(event.reason !== undefined && { "viewport.context.unload.reason": event.reason }),
        },
        undefined,
      ];
  }
}
