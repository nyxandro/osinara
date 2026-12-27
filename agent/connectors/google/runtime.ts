/**
 * The Google connector's code as the core takes it (#596).
 *
 * Export:
 * - `load`: Google's tools, the card of a command that opens data to others, the execution contract put before
 *   each `gws-*` skill, the procedure about a reminder's calendar copy, the OAuth callback, the minute cycle of
 *   the reminder ↔ calendar mirror, the answer whether a written reminder shows in Google Calendar, the look for new
 *   letters a schedule waits for and the removal of a person's own Google once their access is closed.
 *
 * Where the tools show matches what Google had in the core: every family member's private chat, the owner's and
 * family groups, scheduled runs included; a delegated child keeps `execute_google_workspace`, which itself
 * refuses changes outside a live turn (`google-workspace-live-turn.ts`); a private question (`/me`) and an
 * external group get none of them. Skills stay out of external groups.
 */
import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";
import { calendarCopyOutlook } from "./calendar-mirror/calendar-mirror-outlook.js";
import { calendarMirrorDispatchSchedule } from "./calendar-mirror/calendar-mirror-dispatch.js";
import { googleOAuthRoutes } from "./google-workspace/google-oauth-routes.js";
import { googleWorkspaceApprovalCard } from "./google-workspace/google-workspace-approval-card.js";
import { gmailMailCheck } from "./google-workspace/gmail-mail-check.js";
import { googlePersonalConnection } from "./google-workspace/google-personal-connection.js";
import { GOOGLE_WORKSPACE_EXECUTION_GUIDE } from "./google-workspace/google-workspace-skill-instructions.js";
import executeGoogleWorkspace from "./tools/execute_google_workspace.js";
import manageGmailMessage from "./tools/manage_gmail_message.js";
import manageGoogleWorkspaceConnection from "./tools/manage_google_workspace_connection.js";

const TRUSTED_ZONES = new Set(["member", "family_group"] as const);

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    approvalCards: { execute_google_workspace: googleWorkspaceApprovalCard },
    mailCheck: gmailMailCheck,
    personalConnection: googlePersonalConnection,
    reminderCopy: calendarCopyOutlook,
    routes: googleOAuthRoutes(),
    schedules: [calendarMirrorDispatchSchedule()],
    // A connector's skill may name only its own tools, so the `calendarCopy` paragraph rides on the
    // connection tool: it is offered in exactly the chats and scenarios where `manage_reminder` is.
    serviceSkills: [{ environments: new Set(["private", "family"]), name: "reminder-calendar", tools: ["manage_google_workspace_connection"] }],
    skillPreamble: GOOGLE_WORKSPACE_EXECUTION_GUIDE,
    tools: [
      { child: "full", definition: executeGoogleWorkspace, name: "execute_google_workspace", privateQuestion: "none", scenario: true, zones: TRUSTED_ZONES },
      {
        child: "none",
        definition: manageGoogleWorkspaceConnection,
        name: "manage_google_workspace_connection",
        privateQuestion: "none",
        scenario: true,
        zones: TRUSTED_ZONES,
      },
      { child: "none", definition: manageGmailMessage, name: "manage_gmail_message", privateQuestion: "none", scenario: true, zones: TRUSTED_ZONES },
    ],
  });
}
