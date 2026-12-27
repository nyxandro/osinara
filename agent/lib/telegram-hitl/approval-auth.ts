/**
 * Current database authorization for resumed Telegram HITL turns.
 *
 * Exports:
 * - `ApprovalAuthRow`: approval/session fields required to rebuild trusted session auth.
 * - `resolveCurrentApprovalAuth`: revalidates identity, membership, group, and scopes.
 *
 * A button a wake-up in the conversation parked on continues as that wake-up (#618): the auth names the wake-up's
 * schedule, found by the parked turn in the wake-up's run records, so the continuation acts as the wake-up did. The
 * run itself is closed by then and is not named.
 */
import type { SessionAuthContext } from "../../runtime/context.js";
import type { PoolClient } from "pg";

import { CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE } from "../conversation-wakeups/conversation-wakeup-turn.js";
import { REMINDER_OFFERS_ATTRIBUTE } from "../reminder-offers/reminder-offer.js";

type TelegramChatType = "group" | "private" | "supergroup";
type MemoryScope = "family" | "group" | "personal";
type FamilyRole = "member" | "owner" | "recovery_owner";
type GroupType = "external" | "family_private";

export interface ApprovalAuthRow {
  application_session_id: string;
  agent_session_id: string;
  /** The turn parked on the button; null for a button that belongs to no turn. */
  agent_turn_id: string | null;
  expected_telegram_user_id: string;
  family_id: string;
  group_id: string | null;
  owner_user_id: string | null;
  scope: MemoryScope;
  telegram_chat_id: string;
  telegram_chat_type: TelegramChatType;
  telegram_message_id: string;
  /** The topic of the conversation that asked. */
  telegram_forum_topic_id: string | null;
  telegram_message_thread_id: string | null;
  /** The conversation session's sandbox id (`conversation_sessions.thread_id`). */
  thread_id: string;
}

interface IdentityRow {
  family_id: string;
  role: FamilyRole;
  user_id: string;
}

interface GroupRow {
  family_id: string;
  id: string;
  message_mode: "addressed_only" | "all" | "owner_only";
  tool_allowlist: string[];
  type: GroupType;
}

/** The schedule of the wake-up in the conversation whose run the parked turn was, if it was one. */
async function wakeupScheduleOf(client: PoolClient, row: ApprovalAuthRow): Promise<string | null> {
  if (row.agent_turn_id === null) return null;
  // A wake-up's run names its session and turn under the wake-up protocol, which the runs' index covers.
  const result = await client.query<{ schedule_id: string }>(
    `SELECT run.schedule_id::text AS schedule_id
       FROM agent_schedule_runs run
       JOIN agent_schedules schedule ON schedule.id = run.schedule_id
      WHERE run.agent_session_id = $1 AND run.agent_turn_id = $2 AND run.recovery_protocol = 2
        AND schedule.family_id = $3 AND schedule.execution_context = 'conversation'
      LIMIT 1`,
    [row.agent_session_id, row.agent_turn_id, row.family_id],
  );
  return result.rows[0]?.schedule_id ?? null;
}

/** Whether the parked turn could offer a reminder (#636): its answer goes on after the button. */
async function reminderOffersOf(client: PoolClient, row: ApprovalAuthRow): Promise<boolean> {
  if (row.agent_turn_id === null) return false;
  const result = await client.query<{ shown: boolean }>(
    `SELECT auth #>> ARRAY['current', 'attributes', $3::text] = 'true' AS shown FROM agent_turns WHERE session_id = $1 AND id = $2`,
    [row.agent_session_id, row.agent_turn_id, REMINDER_OFFERS_ATTRIBUTE],
  );
  return result.rows[0]?.shown === true;
}

async function findIdentity(client: PoolClient, telegramUserId: string, familyId: string): Promise<IdentityRow | null> {
  const result = await client.query<IdentityRow>(
    `SELECT fm.family_id, fm.role, fm.user_id
       FROM users u
       JOIN family_memberships fm ON fm.user_id = u.id
      WHERE u.telegram_user_id = $1
        AND fm.family_id = $2`,
    [telegramUserId, familyId],
  );
  return result.rows[0] ?? null;
}

export async function resolveCurrentApprovalAuth(client: PoolClient, row: ApprovalAuthRow): Promise<SessionAuthContext | null> {
  const identity = await findIdentity(client, row.expected_telegram_user_id, row.family_id);
  let group: GroupRow | null = null;
  let memoryScopes: MemoryScope[];
  let role: FamilyRole | "external";
  let userId: string | null;

  // Personal approvals remain bound to the current session owner and active family membership.
  if (row.scope === "personal") {
    if (!identity || identity.user_id !== row.owner_user_id || identity.family_id !== row.family_id || row.telegram_chat_type !== "private") return null;
    memoryScopes = ["personal", "family"];
    role = identity.role;
    userId = identity.user_id;
  } else {
    const groupResult = await client.query<GroupRow>(
      `SELECT id, family_id, type, message_mode, tool_allowlist
         FROM telegram_groups
        WHERE id = $1 AND telegram_chat_id = $2`,
      [row.group_id, row.telegram_chat_id],
    );
    group = groupResult.rows[0] ?? null;
    if (!group || group.family_id !== row.family_id || row.telegram_chat_type === "private") return null;

    // Family groups require current membership; external groups retain identity only for members.
    const familyIdentity = identity?.family_id === group.family_id ? identity : null;
    if (group.type === "family_private") {
      if (!familyIdentity || row.scope !== "family") return null;
      memoryScopes = ["family"];
      role = familyIdentity.role;
      userId = familyIdentity.user_id;
    } else {
      if (row.scope !== "group") return null;
      // A parked approval cannot outlive owner-role revocation in an owner-only external group.
      if (group.message_mode === "owner_only" && familyIdentity?.role !== "owner") return null;
      memoryScopes = ["group"];
      role = familyIdentity?.role ?? "external";
      userId = familyIdentity?.user_id ?? null;
    }
  }

  const wakeupScheduleId = await wakeupScheduleOf(client, row);
  const reminderOffers = await reminderOffersOf(client, row);
  // Only freshly read database policy enters the continuation turn.
  return {
    attributes: {
      applicationSessionId: row.application_session_id,
      ...(wakeupScheduleId === null ? {} : { [CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE]: wakeupScheduleId }),
      ...(reminderOffers ? { [REMINDER_OFFERS_ATTRIBUTE]: "true" } : {}),
      // The continuation turn opens the session's sandbox (its skills are synced there) by this id.
      sandboxSessionId: row.thread_id,
      telegramApprovalContinuation: "true",
      osinaraTelegramResponseSessionId: row.agent_session_id,
      telegramApprovalScope: row.scope,
      familyId: row.family_id,
      memoryScopes,
      role,
      telegramChatId: row.telegram_chat_id,
      telegramChatType: row.telegram_chat_type,
      telegramMessageId: row.telegram_message_id,
      telegramActorId: row.expected_telegram_user_id,
      telegramActorKind: "telegram_user",
      ...(row.telegram_message_thread_id === null ? {} : { telegramMessageThreadId: row.telegram_message_thread_id }),
      // Of a private chat (#644): without it what the turn sets after the button would leave the topic.
      ...(row.scope === "personal" && row.telegram_forum_topic_id !== null ? { telegramForumTopicId: row.telegram_forum_topic_id } : {}),
      telegramUserId: row.expected_telegram_user_id,
      ...(group ? { groupId: group.id, groupType: group.type } : {}),
      ...(group && group.type !== "family_private" ? { toolAllowlist: group.tool_allowlist } : {}),
    },
    authenticator: "telegram",
    principalId: userId ?? `telegram:${row.expected_telegram_user_id}`,
    principalType: "user",
  };
}
