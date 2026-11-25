/**
 * The only module that imports `@viewportai/core`. Everything Context uses from core is re-exported here, so an
 * API difference between core's DESIGN.md and its real code is fixed in one place.
 */
export {
  type CompiledMatcher,
  compileMatcher,
  defineTool,
  didYouMean,
  emit,
  jcsDigest,
  type PathSegment,
  type SinkLike as Sink,
  SpecError,
  type SpecIssue,
  stableJson,
  type Tool,
  type ToolContext,
  type ToolMiddleware,
  toErrorInfo,
  ViewportError,
  wrapTool,
} from "@viewportai/core";
export { defineValidator, type SpecSource } from "@viewportai/core/schema";
export { loadYaml, type YamlDocument } from "@viewportai/core/yaml";
