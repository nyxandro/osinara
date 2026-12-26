/**
 * Tool results on the clock of the chat.
 *
 * Export:
 * - `withLocalMomentTools`: the turn's tool surface whose results name every moment in the chat's zone.
 *
 * Key constructs:
 * - The tools go on returning UTC instants; the one place where a result becomes the model's text rewrites them, so
 *   a new tool cannot forget to.
 * - What a command, a file or a page holds is shown letter for letter: those tools are left alone, and so is the
 *   printed output a connector's program returns as one text. The model
 *   converts such a moment itself, knowing the chat's zone from the clock of the turn.
 * - The zone is asked for only when a tool has answered, and while it is unknown the results keep their UTC mark.
 *   By then the action is done, so a failure to read the zone never becomes the call's error (`onChatClock`).
 */
import type { SessionAuth } from "../../runtime/context.js";
import type { ToolDefinition, ToolModelOutput } from "../../runtime/tool.js";
import { projectToolOutput } from "../tool-output-projection.js";
import { onChatClock } from "./chat-timezone.js";
import { withLocalMoments, withLocalMomentsInText } from "./local-moment.js";

type AnyToolDefinition = ToolDefinition<any, any>;

const LETTER_FOR_LETTER_TOOLS: ReadonlySet<string> = new Set([
  "bash", "glob", "grep", "load_skill", "read_file", "web_fetch", "web_search", "write_file",
]);

function localized(output: ToolModelOutput, timezone: string): ToolModelOutput {
  switch (output.type) {
    case "json": return { ...output, value: withLocalMoments(output.value, timezone) };
    case "text": return { ...output, value: withLocalMomentsInText(output.value, timezone) };
    case "content": return {
      ...output,
      value: output.value.map((part) => part.type === "text" ? { ...part, text: withLocalMomentsInText(part.text, timezone) } : part),
    };
  }
}

export function withLocalMomentTools(
  surface: Readonly<Record<string, AnyToolDefinition>>,
  auth: SessionAuth,
): Record<string, AnyToolDefinition> {
  return Object.fromEntries(Object.entries(surface).map(([name, definition]) => {
    if (LETTER_FOR_LETTER_TOOLS.has(name) || definition.runtimeAction !== undefined) return [name, definition];
    return [name, {
      ...definition,
      async toModelOutput(output: unknown) {
        return await onChatClock(auth, await projectToolOutput(definition, output), localized);
      },
    }];
  }));
}
