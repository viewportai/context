import type { Prompt } from "../prompt.js";
import { conversation, jsonTool } from "./shared.js";

/**
 * google-genai fields: `systemInstruction`, `tools` with `functionDeclarations` (raw JSON Schema via
 * `parametersJsonSchema`), and `contents` (`messages`, then the input as a user turn) when the prompt has either.
 * Gemini has no deferral; unloaded tools are not declared. Spread `config` fields into `GenerateContentConfig`.
 *
 *     const { contents, ...config } = renderGemini(session.prompt("hi"));
 *     await ai.models.generateContent({ model, contents, config });
 */
export function renderGemini(p: Prompt): Record<string, unknown> {
  const functionDeclarations = p.tools.map((t) => {
    const j = jsonTool(t);
    return {
      name: j.name,
      description: j.description,
      parametersJsonSchema: j.input_schema,
      ...(j.provider_options?.gemini ?? {}),
    };
  });
  const contents = conversation(p, (text) => ({ role: "user", parts: [{ text }] }));
  return {
    ...(p.system && { systemInstruction: { parts: [{ text: p.system }] } }),
    ...(functionDeclarations.length > 0 && { tools: [{ functionDeclarations }] }),
    ...(contents && { contents }),
  };
}
