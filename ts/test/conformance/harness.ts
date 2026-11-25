/**
 * Runs spec/conformance cases against the TypeScript implementation. `test/conformance.test.ts` asserts the
 * committed `expect` values; with UPDATE_CONFORMANCE=1 it rewrites them instead (the TS implementation is the
 * reference). The Python suite reads the same files.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { jcsDigest, stableJson, type Tool } from "@viewportai/core";
import {
  type ContextEvent,
  countTool,
  defineSkill,
  estimate,
  firstSentence,
  normalizeText,
  type Prompt,
  parseSkill,
  type RegistryOptions,
  type Session,
  type SessionInit,
  type SkillInit,
  SkillRegistry,
  type TokenCounter,
  toolText,
  truncateText,
} from "../../src/index.js";
import { wordCounter } from "../../src/testing/index.js";

export const ROOT = new URL("../../../spec/conformance/", import.meta.url);

export interface Suite {
  description: string;
  cases: Array<{ id: string; input: Record<string, unknown>; expect?: unknown }>;
}

export function readSuite(name: string): Suite {
  return JSON.parse(readFileSync(new URL(`${name}/vectors.json`, ROOT), "utf8")) as Suite;
}

export function writeSuite(name: string, suite: Suite): void {
  writeFileSync(new URL(`${name}/vectors.json`, ROOT), `${JSON.stringify(suite, null, 1)}\n`);
}

/** Round-trip through JSON so expectations compare as plain data (drops undefined, functions). */
const plain = (v: unknown): unknown => JSON.parse(JSON.stringify(v ?? null));

function counterOf(name: unknown): TokenCounter {
  if (name === undefined || name === "estimate") return estimate();
  if (name === "words") return wordCounter();
  throw new Error(`unknown conformance counter ${String(name)}`);
}

interface ToolSpec {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
}

/** Vector tools return the string "<name> ok". */
function toolOf(t: ToolSpec): Tool {
  return { ...t, execute: async () => `${t.name} ok` } as Tool;
}

const OPTION_KEYS: Record<string, string> = {
  budget: "budget",
  expose: "expose",
  catalog: "catalog",
  catalog_limit: "catalogLimit",
  on_over_budget: "onOverBudget",
  always: "always",
  required: "required",
  allow: "allow",
  resources: "resources",
  tool_name: "toolName",
  instructions: "instructions",
  ambient: "ambient",
  unbound: "unbound",
  router: "router",
};

/** Wire (snake_case) options to TS options. */
function optionsOf(o: Record<string, unknown> = {}): RegistryOptions {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) {
    if (k === "counter") out.counter = counterOf(v);
    else if (OPTION_KEYS[k]) out[OPTION_KEYS[k] as string] = v;
    else throw new Error(`unknown conformance option ${k}`);
  }
  return out as RegistryOptions;
}

function skillOf(s: Record<string, unknown>): SkillInit {
  return s as unknown as SkillInit;
}

export function registryOf(input: Record<string, unknown>, events?: ContextEvent[]): SkillRegistry {
  const r = input.registry as {
    skills: Record<string, unknown>[];
    tools?: ToolSpec[];
    options?: Record<string, unknown>;
  };
  return new SkillRegistry(
    r.skills.map((s) => defineSkill(skillOf(s))),
    {
      tools: (r.tools ?? []).map(toolOf),
      ...optionsOf({ counter: "estimate", ...(r.options ?? {}) }),
      ...(events && { onEvent: (e: ContextEvent) => events.push(plain(e) as ContextEvent) }),
    },
  );
}

/** Everything a prompt must reproduce: the summary plus every renderer's bytes. */
export function promptRecord(p: Prompt): Record<string, unknown> {
  return {
    ...(plain(p.toJSON()) as Record<string, unknown>),
    render: {
      anthropic: stableJson(p.render("anthropic")),
      anthropic_bound: stableJson(p.render("anthropic", { expose: "bound", cacheTtl: "1h" })),
      openai: stableJson(p.render("openai", { cacheKey: true })),
      openai_allowed: stableJson(p.render("openai", { expose: "allowed" })),
      openai_chat: stableJson(p.render("openai", { api: "chat", expose: "allowed" })),
      gemini: stableJson(p.render("gemini")),
      generic: stableJson(p.render("generic")),
    },
  };
}

type Step = Record<string, unknown> & { op: string };

async function runStep(session: Session, step: Step): Promise<unknown> {
  switch (step.op) {
    case "load":
      try {
        return { result: plain(session.load(step.skill as string)) };
      } catch (err) {
        return { error: (err as { code?: string }).code };
      }
    case "unload":
      try {
        return { result: session.unload(step.skill as string) };
      } catch (err) {
        return { error: (err as { code?: string }).code };
      }
    case "call": {
      const r = await session.call(step.tool as string, (step.args ?? {}) as Record<string, unknown>, {
        ...(step.call_id !== undefined && { callId: step.call_id as string }),
      });
      const { value: _v, ...rest } = r;
      return plain(rest);
    }
    case "parallel": {
      const calls = step.calls as Array<{ tool: string; args?: Record<string, unknown> }>;
      const rs = await Promise.all(calls.map((c) => session.call(c.tool, c.args ?? {})));
      return rs.map(({ value: _v, ...rest }) => plain(rest));
    }
    case "prompt": {
      const p = session.prompt(step.input as string | undefined, {
        ...(step.messages !== undefined && { messages: step.messages as unknown[] }),
        ...(step.extra !== undefined && { extra: step.extra as never }),
      });
      return promptRecord(p);
    }
    case "next_step":
      session.nextStep();
      return { result: true };
    case "state":
      return plain({
        state: session.state,
        loaded: session.loaded.map((l) => ({ name: l.name, via: l.via, tier: l.tier, tokens: l.tokens })),
        visible: session.visibleToolNames,
      });
    case "sync":
      session.sync(step.messages as unknown[]);
      return plain({ loaded: session.loadedNames, visible: session.visibleToolNames });
    default:
      throw new Error(`unknown op ${step.op}`);
  }
}

/** Compute the expectation for one case of a suite. */
export async function compute(suite: string, input: Record<string, unknown>): Promise<unknown> {
  switch (suite) {
    case "skills": {
      const r = parseSkill(input.skill_md as string, {
        ...(input.file !== undefined && { file: input.file as string }),
        ...(input.dir_name !== undefined && { dirName: input.dir_name as string }),
        ...(input.sidecar !== undefined && {
          sidecar: { text: input.sidecar as string, file: "agents/viewport.yaml" },
        }),
        ...(input.resources !== undefined && { resources: input.resources as string[] }),
        ...(input.strict !== undefined && { strict: input.strict as boolean }),
      });
      const issue = (i: { path: string; code: string; line?: number }) => ({
        path: i.path,
        code: i.code,
        ...(i.line !== undefined && { line: i.line }),
      });
      return plain({
        ...(r.skill && { skill: r.skill }),
        issues: r.issues.map(issue),
        warnings: r.warnings.map(issue),
      });
    }
    case "tools": {
      const tool = input.tool as ToolSpec;
      const schema = {
        name: tool.name,
        ...(tool.description !== undefined && { description: tool.description }),
        input_schema: tool.input_schema,
      };
      return {
        text: toolText(schema),
        digest: jcsDigest(schema),
        estimate: countTool(estimate(), schema),
        words: countTool(wordCounter(), schema),
      };
    }
    case "text": {
      const counter = counterOf(input.counter);
      const count = (t: string) => counter.count(t);
      if (input.fn === "first_sentence") return firstSentence(input.text as string);
      if (input.fn === "normalize") return normalizeText(input.text as string);
      if (input.fn === "truncate") return truncateText(input.text as string, input.cap as number, count);
      throw new Error(`unknown text fn ${String(input.fn)}`);
    }
    case "prompt":
    case "loads":
    case "transcript": {
      const events: ContextEvent[] = [];
      const registry = registryOf(input, events);
      const init = optionsOf((input.session as Record<string, unknown>) ?? {}) as SessionInit;
      if (input.state !== undefined) init.state = input.state as never;
      if (input.messages !== undefined) init.messages = input.messages as unknown[];
      const session = registry.session(init);
      const steps: unknown[] = [];
      events.length = 0;
      for (const step of (input.steps ?? []) as Step[]) {
        const output = await runStep(session, step);
        steps.push({ output, events: events.splice(0) });
      }
      return { registry_digest: registry.digest, steps };
    }
    default:
      throw new Error(`unknown suite ${suite}`);
  }
}

export const SUITES = ["skills", "tools", "text", "prompt", "loads", "transcript"] as const;
