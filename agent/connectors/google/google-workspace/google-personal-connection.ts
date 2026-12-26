/**
 * One person's own Google when the owner closes their access (#642).
 *
 * Export:
 * - `googlePersonalConnection`: whether they connected one, and its removal — the reminders' calendar in Google, the
 *   tokens and the `gws` profile. The grant itself stays listed in the person's Google account, as after an ordinary
 *   disconnect: without the tokens deleted here nobody can use it.
 *
 * The person has no membership by then, so nothing here checks a live right. Google being down leaves only the calendar
 * behind; the tokens go all the same.
 */
import type { PersonalConnection } from "../../host/contract.js";
import { finishDisconnect, removeCalendarWith } from "../calendar-mirror/calendar-mirror-connection.js";
import { withFormerPersonAccount } from "./google-execution-authorization.js";
import { googleIntegrationRepository } from "./google-integration-repository.js";
import { googleWorkspaceProfileStore } from "./google-workspace-profile-store.js";

const CALENDAR_LEFT = "Календарь напоминаний в Google этого человека удалить не удалось: он остался у него, но больше не обновляется.";

export const googlePersonalConnection: PersonalConnection = {
  close: async (person) => {
    const calendar = await removeCalendarWith(person.workspaceId, (encryptionKey, operation) =>
      withFormerPersonAccount(person.workspaceId, encryptionKey, operation));
    try {
      await googleIntegrationRepository.disconnectFormerPerson(
        person,
        async () => await googleWorkspaceProfileStore.remove(person.workspaceId),
      );
    } finally {
      await finishDisconnect(person.workspaceId);
    }
    return { leftover: calendar === "failed" ? CALENDAR_LEFT : null };
  },
  exists: async (person) => await googleIntegrationRepository.hasAccount(person.workspaceId),
};
