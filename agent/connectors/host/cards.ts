/**
 * What a connector's confirmation card is built from (#596).
 *
 * Exports, the core's own: `ApprovalMessageInput`, the card the core lays out; `approvalFact`,
 * `sanitizeApprovalLine`, `genericApprovalFacts` — lines of the model's input flattened to one line each;
 * `escapeApprovalText` — a value kept character for character with its control characters made visible, for
 * what must be shown exactly, such as a command; `readableApprovalValue` — one scalar as a bounded line.
 *
 * Every line a card shows goes through one of these, so the core's check of the card never has to refuse it.
 */
export {
  approvalFact,
  type ApprovalMessageInput,
  escapeApprovalText,
  genericApprovalFacts,
  readableApprovalValue,
  sanitizeApprovalLine,
} from "../../lib/telegram-hitl/approval-message.js";
