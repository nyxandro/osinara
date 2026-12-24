/**
 * The core's tool building blocks a connector may use (#596).
 *
 * Exports, the core's own and unchanged: `defineTool`, `ToolContext`, `ToolDefinition`, `SessionContext`,
 * `AppError`, `isAppError`, `ModelFacingError`, `groupApprovalDenial`, `withConfirmedCall`, `ConfirmedCall`,
 * `flatActionInput` — the input of a tool whose actions take different fields, `withForeignTextNote` and
 * `ForeignText` — the note that names who wrote a text the tool brought from outside (#637).
 * A tool that may safely run again after a crash says so with `replaySafe` in `defineTool`.
 */
export { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
export { flatActionInput } from "../../runtime/tools/flat-action-input.js";
export type { SessionContext } from "../../runtime/context.js";
export { AppError, isAppError } from "../../lib/app-error.js";
export { ModelFacingError } from "../../lib/model-facing-error.js";
export { type ForeignText, withForeignTextNote } from "../../lib/foreign-text.js";
export { groupApprovalDenial } from "../../lib/telegram-hitl/approval-surface.js";
export { type ConfirmedCall, withConfirmedCall } from "../../lib/require-tool-approval-evidence.js";
