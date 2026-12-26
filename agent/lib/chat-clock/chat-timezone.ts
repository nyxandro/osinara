/**
 * Whose clock a chat runs on.
 *
 * Exports:
 * - `ChatClockIdentity`, `chatTimezoneOf`: the zone for a verified chat and person, null while nobody has named one.
 * - `chatTimezone`: the same for the verified session of a turn.
 * - `chatTimezoneRepository`: the injectable form for the Telegram entry.
 *
 * Key constructs:
 * - An external group has one clock for everybody, the one its reminders use. Elsewhere it is the clock of the
 *   person the turn answers: their saved zone, which reminders and `get_current_time` read too.
 * - An unknown zone stays unknown: the callers then show UTC and say so, and the agent asks the person.
 */
import type { SessionAuth } from "../../runtime/context.js";
import { currentTimeRepository } from "../current-time-repository.js";
import { GROUP_REMINDER_TIMEZONE } from "../reminders/reminder-config.js";

const ACCOUNT_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

export interface ChatClockIdentity {
  readonly familyId: string;
  /** Null for a private chat. */
  readonly groupType: string | null;
  /** Null for a participant without an account. */
  readonly userId: string | null;
}

export async function chatTimezoneOf(identity: ChatClockIdentity): Promise<string | null> {
  if (identity.groupType === "external") return GROUP_REMINDER_TIMEZONE;
  return identity.userId === null ? null : await currentTimeRepository.findUserTimezone(identity.userId, identity.familyId);
}

export async function chatTimezone(auth: SessionAuth): Promise<string | null> {
  const caller = auth.current;
  const { familyId, groupType } = caller?.attributes ?? {};
  if (groupType === "external") return GROUP_REMINDER_TIMEZONE;
  // A turn without an account of the family, such as a channel's, has nobody's clock.
  if (caller?.principalType !== "user" || typeof familyId !== "string" || !ACCOUNT_ID.test(caller.principalId)) return null;
  return await chatTimezoneOf({ familyId, groupType: typeof groupType === "string" ? groupType : null, userId: caller.principalId });
}

export const chatTimezoneRepository = { timezoneOf: chatTimezoneOf };
