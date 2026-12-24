/**
 * Typed model-facing Google Workspace execution boundary.
 *
 * Exports:
 * - `execute_google_workspace`: reviewed argv execution; reads and ordinary changes run at once in a
 *   live turn and in a wake-up in the conversation, a command that opens the user's data to other people waits for
 *   the owner's button, and a delegated task or a separate scenario run only reads. A letter may attach files of the
 *   workspace, and a letter's own file is saved into the workspace with `saveTo` (#618). Letters, events and documents
 *   come back with a note of who wrote them, and the person hears of a wake-up's letter to a new address (#637).
 */
import { noteWakeupExternalChange } from "../../host/caller.js";
import { AppError, defineTool, groupApprovalDenial, type SessionContext, withForeignTextNote } from "../../host/tools.js";
import { z } from "zod";

import {
  classifyGoogleWorkspaceCommand,
  classifyModelFacingGoogleWorkspaceCommand,
  isGoogleWorkspaceAccessGrant,
} from "../google-workspace/google-workspace-command-check.js";
import { gmailAttachmentSaveRefusal, saveGmailAttachment } from "../google-workspace/gmail-attachment-save.js";
import { googleForeignText } from "../google-workspace/google-foreign-text.js";
import { GOOGLE_CONNECTOR_NAME } from "../google-workspace/google-integration-contract.js";
import { googleWorkspaceChangeRefusal } from "../google-workspace/google-workspace-live-turn.js";
import {
  executeGoogleWorkspace,
} from "../google-workspace/google-workspace-executor.js";
import { wakeupRecipientNotice } from "../google-workspace/wakeup-recipient-notice.js";

export { createGoogleWorkspaceExecutor } from "../google-workspace/google-workspace-executor.js";

const commandSchema = z.object({
  argv: z.array(z.string().min(1).max(64 * 1024)).min(1).max(128).describe(
    "Exact gws arguments without the binary name or shell quoting; the API resource and method go as separate elements"
  ),
  saveTo: z.string().min(1).max(1_024).optional().describe(
    "Only with gmail users messages attachments get, and required there: a new file of the workspace, such as /workspace/personal/inbox/form.pdf. The file is saved and you get its path and size, not its content."
  ),
}).strict();

/** The command's words before its first flag, such as `gmail +send`: what was done, without what it carried. */
function commandRoute(argv: readonly string[]): string {
  const end = argv.findIndex((part) => part.startsWith("-"));
  return (end === -1 ? argv : argv.slice(0, end)).join(" ");
}

// Checked before the model-facing route hints: those name manage_gmail_message, which a delegated
// task does not have and a scenario run may not use either.
function changeRefusal(argv: readonly string[], ctx: Pick<SessionContext, "session">): AppError | null {
  return classifyGoogleWorkspaceCommand(argv) === "mutation" ? googleWorkspaceChangeRefusal(ctx) : null;
}

export default defineTool({
  approval: ({ session, toolInput }) => {
    try {
      const argv = toolInput?.argv ?? [];
      const refusal = changeRefusal(argv, { session });
      if (refusal) return { reason: refusal.message, type: "denied" };
      classifyModelFacingGoogleWorkspaceCommand(argv);
      if (!isGoogleWorkspaceAccessGrant(argv)) return "not-applicable";
      return groupApprovalDenial({ session }) ?? "user-approval";
    } catch (error) {
      return {
        type: "denied",
        reason: error instanceof AppError
          ? error.message
          : "AGENT_GOOGLE_WORKSPACE_COMMAND_FORBIDDEN: Команда отсутствует в allowlist",
      };
    }
  },
  description:
    "Run a permitted Google Workspace command in the current personal/family profile. This is the only way to run gws; Bash has neither the binary nor the Google profile. Pass the exact argv without gws. For unread mail: [\"gmail\",\"+triage\",\"--max\",\"20\",\"--labels\"]. To read a message: [\"gmail\",\"+read\",\"--id\",\"<id>\",\"--headers\"] returns its text; users.messages.get returns the body base64-encoded, which you cannot read. For the calendar: [\"calendar\",\"+agenda\",\"--today\"] (set the period and timezone by the task). The + sign is required for a helper. Pass the API resource and method as separate elements: [\"gmail\",\"users\",\"messages\",\"list\",\"--params\",\"{\\\"userId\\\":\\\"me\\\",\\\"q\\\":\\\"is:unread\\\"}\"]. In a mail search a date in after: or before: is a day only (after:2026/10/01): Gmail finds nothing, without an error, when a clock time follows it. For letters since some moment take the day before it and skip the ones you know. Help: [\"schema\",\"gmail.users.messages.list\"] or [\"schema\",\"calendar.events.list\"]. Change the state of Gmail messages only through manage_gmail_message: all selected messages in one call, up to 30 messageIds, together with the profileRef from the read result unchanged. A change runs at once. Only a command that opens the user's data to others (forwarding, filters, delegates, send-as, Drive sharing or publishing, calendar sharing) waits for the owner's button, fits 3000 JSON characters and is unavailable in a shared chat. A delegated task or a separate scenario run only reads; a wake-up in the conversation acts like a live turn. To attach files of the workspace, add -a and the file's path, such as /workspace/personal/act.docx, to gmail +send, +reply, +reply-all or +forward: up to 10 files and 25 MB together; a document you prepared yourself goes to the person for approval before you send it. A letter that matters (a claim, an application, documents, personal data) is saved with --draft first, checked and then sent by its draft id, as the skills for sending say. To save a letter's file: gmail users messages attachments get with saveTo. No other file arguments.",
  inputSchema: commandSchema,
  async execute(input, ctx) {
    const saveRefusal = gmailAttachmentSaveRefusal(input.argv, input.saveTo);
    if (saveRefusal) throw saveRefusal;
    const refusal = changeRefusal(input.argv, ctx);
    if (refusal) throw refusal;
    classifyModelFacingGoogleWorkspaceCommand(input.argv);
    // A letter's file goes into the workspace, past the model (#618).
    if (input.saveTo !== undefined) return await saveGmailAttachment(input.argv, input.saveTo, ctx);
    const result = await executeGoogleWorkspace({ argv: input.argv }, ctx);
    if (result.kind === "mutation") {
      noteWakeupExternalChange(ctx.session, { action: commandRoute(input.argv), connector: GOOGLE_CONNECTOR_NAME });
      const told = await wakeupRecipientNotice({ argv: input.argv, stdout: result.stdout }, ctx);
      return told === null ? result : { ...result, applicationNotice: told };
    }
    const foreignText = googleForeignText(input.argv);
    return foreignText === null ? result : withForeignTextNote(foreignText, result);
  },
});
