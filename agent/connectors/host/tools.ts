/**
 * The core's tool building blocks a connector may use (#596).
 *
 * Exports: `defineTool`, `ToolDefinition`, `ToolContext`, `AppError`, `ModelFacingError`,
 * `groupApprovalDenial` — the core's own, unchanged.
 */
export { defineTool, type ToolContext, type ToolDefinition } from "../../runtime/tool.js";
export { AppError } from "../../lib/app-error.js";
export { ModelFacingError } from "../../lib/model-facing-error.js";
export { groupApprovalDenial } from "../../lib/telegram-hitl/approval-surface.js";
