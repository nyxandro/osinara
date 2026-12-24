/**
 * The reviewed Google Workspace allowlist as the agent's tools use it (#596).
 *
 * Exports:
 * - `classifyGoogleWorkspaceCommand`, `classifyModelFacingGoogleWorkspaceCommand`, `isGoogleWorkspaceAccessGrant`,
 *   `googleWorkspaceAttachmentArguments`: the allowlist's answers; a refusal becomes the error the model corrects from — a `ModelFacingError` for a
 *   forbidden command, an `AppError` for parameters too large to show on a card. The model-facing one also refuses a
 *   Gmail search Gmail would answer with silence (`gmail-search-date.ts`).
 * - `GoogleWorkspaceCommandKind`.
 *
 * The allowlist itself (`google-workspace-command-policy.ts`) imports nothing outside Google's folder, because
 * the sandbox runner bundles it to check every command again; the translation lives here, at the agent's side.
 */
import { AppError, ModelFacingError } from "../../host/tools.js";
import { gmailSearchDateRefusal } from "./gmail-search-date.js";
import { GoogleWorkspaceCommandRefusal } from "./google-workspace-command-errors.js";
import * as policy from "./google-workspace-command-policy.js";

export type { GoogleWorkspaceCommandKind } from "./google-workspace-command-policy.js";

function modelFacing(refusal: GoogleWorkspaceCommandRefusal): AppError {
  if (refusal.correction === null) return new AppError(refusal.code, refusal.reason, { cause: refusal });
  return new ModelFacingError({
    category: "input",
    code: refusal.code,
    correction: refusal.correction,
    reason: refusal.reason,
    retryable: true,
    sideEffectStatus: "not_started",
    ...(refusal.example === null ? {} : { example: refusal.example }),
  }, { cause: refusal });
}

function checked<T>(check: () => T): T {
  try {
    return check();
  } catch (error) {
    if (error instanceof GoogleWorkspaceCommandRefusal) throw modelFacing(error);
    throw error;
  }
}

export function classifyGoogleWorkspaceCommand(argv: readonly string[]): policy.GoogleWorkspaceCommandKind {
  return checked(() => policy.classifyGoogleWorkspaceCommand(argv));
}

export function classifyModelFacingGoogleWorkspaceCommand(argv: readonly string[]): policy.GoogleWorkspaceCommandKind {
  const kind = checked(() => policy.classifyModelFacingGoogleWorkspaceCommand(argv));
  const searchRefusal = gmailSearchDateRefusal(argv);
  if (searchRefusal !== null) throw searchRefusal;
  return kind;
}

export function isGoogleWorkspaceAccessGrant(argv: readonly string[]): boolean {
  return checked(() => policy.isGoogleWorkspaceAccessGrant(argv));
}

export function googleWorkspaceAttachmentArguments(argv: readonly string[]): string[] {
  return checked(() => policy.googleWorkspaceAttachmentArguments(argv));
}
