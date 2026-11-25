/**
 * Viewport Context: progressive skill loading, per-skill tool binding, context budgets and cache-friendly prompt
 * assembly for any agent stack.
 *
 *     const skills = await loadSkills("skills", { tools: [lookupOrder, issueRefund], budget: 8_000 });
 *     const session = skills.session();
 *     session.prompt("My order arrived damaged.").toolNames; // ["load_skill"]
 */
export {
  type BuiltinSchema,
  type LoadResult,
  RESOURCE_TOOL,
  SEARCH_TOOL,
  skillBlock,
  skillSection,
} from "./builtins.js";
export { type CatalogLevel, catalogEntry, renderCatalog } from "./catalog.js";
export {
  CONFIG_FILES,
  type ContextBudget,
  type ContextConfig,
  defineConfig,
  type Expose,
  envConfig,
  type LoadedConfig,
  loadConfig,
  type ResolvedOptions,
  type SessionOptions,
  type ViewportConfig,
} from "./config.js";
/** Core types Context's API speaks, re-exported for convenience. */
export type { Tool, ToolContext, ToolMiddleware } from "./core.js";
export { ContextBudgetExceeded, ContextError, SkillNotFound, ToolNotLoaded } from "./errors.js";
export type {
  ContextAssemblyEvent,
  ContextEvent,
  ContextEventListener,
  EventDetail,
  LoadStatus,
  SkillLoadEvent,
  SkillUnloadEvent,
  Via,
} from "./events.js";
export { type ExportOptions, type ExportResult, exportSkills } from "./export.js";
export { type LintIssue, type LintOptions, RECOMMENDED_MAX_LINES, RECOMMENDED_MAX_TOKENS } from "./lint.js";
export {
  type BudgetReport,
  type Dropped,
  type ExtraSection,
  Prompt,
  type PromptOptions,
  type Provider,
  type Renderer,
  registerRenderer,
  type Section,
  type Tier,
} from "./prompt.js";
export {
  type LoadOptions,
  loadSkills,
  type RegistryOptions,
  SkillRegistry,
  type SkillTokens,
  toolSchema,
} from "./registry.js";
export {
  type AnthropicRenderOptions,
  type AnthropicRequest,
  type AnthropicTextBlock,
  type AnthropicTool,
  type AnthropicToolResultBlock,
  anthropicExpose,
  anthropicToolResult,
  renderAnthropic,
} from "./render/anthropic.js";
export { renderGemini } from "./render/gemini.js";
export { type GenericRequest, renderGeneric } from "./render/generic.js";
export { type OpenAIRenderOptions, openaiExpose, renderOpenAI } from "./render/openai.js";
export { type JsonTool, jsonTool } from "./render/shared.js";
export { type KeywordRouterOptions, keywordRouter } from "./routers/keyword.js";
export { type Router, type RouterFactory, registerRouter, resolveRouter } from "./routers/router.js";
export {
  type CallOptions,
  isResourcePath,
  type LoadedEntry,
  type LoadedSkill,
  type Placement,
  RESOURCE_CAP,
  Session,
  type SessionInit,
  type SessionState,
  type SessionStateEntry,
  type ToolResult,
} from "./session.js";
export {
  ALWAYS_PRIORITY,
  DEFAULT_PRIORITY,
  defineSkill,
  type Loading,
  type ParseOptions,
  type ParseResult,
  parseSkill,
  type Skill,
  type SkillInit,
  type Trigger,
} from "./skill.js";
export { type DirOptions, fromDir, inline, type RawSkill, type SkillSource } from "./source.js";
export { firstSentence, normalizeText, truncateText } from "./text.js";
export {
  type AnthropicCountingClient,
  type CounterClients,
  type CounterFactory,
  countTool,
  estimate,
  type GeminiCountingClient,
  type OpenAICountingClient,
  registerCounter,
  resolveCounter,
  TOOL_OVERHEAD,
  type TokenCounter,
  type ToolSchema,
  toolText,
} from "./tokens/counter.js";
export { estimateTokens } from "./tokens/estimate.js";
export * as counters from "./tokens/index.js";
