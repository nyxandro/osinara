/**
 * The Google connector's declaration (#596): data the core reads without running Google's code.
 *
 * Export:
 * - `GOOGLE_DECLARATION`: Google Workspace (mail, calendar, documents, files, contacts) through `gws`, and the
 *   copy of the person's reminders in Google Calendar.
 *
 * The file imports nothing of Google's code, so a failure there never hides these facts: while Google is down,
 * the core still names it unavailable in the model's instructions, answers its callback with 503 and takes the
 * closing sentence off a settled confirmation card.
 */
import { defineConnector } from "../host/contract.js";

/** The closing sentence of a card for a command that opens the person's Google data to others. */
export const GOOGLE_WORKSPACE_CONSEQUENCE =
  "Команда будет выполнена один раз в текущем профиле. Автоматического повтора при ошибке не будет.";

const PROMPT_LINE =
  "- Mail, calendar, documents and contacts in Google: `execute_google_workspace`. Changes in Google Workspace (mail, calendar, documents, files, contacts), including sending and deleting, are carried out on an explicit request without additional confirmation. A scenario run only reads Google Workspace: before creating one that needs a Google change, tell the person it will only report what to do.";

export const GOOGLE_DECLARATION = defineConnector({
  approvalConsequences: [GOOGLE_WORKSPACE_CONSEQUENCE],
  infra: {
    environment: ["GOOGLE_OAUTH_CLIENT_ID", "GOOGLE_OAUTH_CLIENT_SECRET"],
    nginxLocations: ["/v1/google-oauth/callback"],
    programs: ["/opt/osinara/gws"],
    volumes: ["google-workspace-credentials"],
  },
  holdsPersonalConnections: true,
  mailCheckTool: "execute_google_workspace",
  name: "google",
  noticeKinds: ["calendar_mirror_notice", "wakeup_recipient_notice"],
  promptLines: { family_group: PROMPT_LINE, guest: PROMPT_LINE, member: PROMPT_LINE, owner: PROMPT_LINE },
  routePaths: [{ method: "GET", path: "/v1/google-oauth/callback" }],
  secretPatterns: [],
  tables: ["integration_accounts", "integration_credentials", "oauth_authorizations", "calendar_mirror_profiles", "calendar_mirror_copies"],
  title: "Google",
});
