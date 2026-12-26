/**
 * What the model reads of a tool's output.
 *
 * Export:
 * - `projectToolOutput`: the tool's own projection, or the runtime's default one.
 *
 * Wrappers that add to a result or rewrite it need the projection the runtime would have made.
 */
import type { ToolDefinition, ToolModelOutput } from "../runtime/tool.js";

type AnyToolDefinition = ToolDefinition<any, any>;

export async function projectToolOutput(definition: AnyToolDefinition, output: unknown): Promise<ToolModelOutput> {
  if (definition.toModelOutput) return await definition.toModelOutput(output);
  // Mirrors the runtime (`runtime/turn/tool-calls.ts`) for a tool without its own projection: text
  // stays text, everything else is JSON.
  return typeof output === "string"
    ? { type: "text", value: output }
    : { type: "json", value: output ?? null };
}
