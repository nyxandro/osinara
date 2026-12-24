/**
 * The members of the owner's family in PostgreSQL (#642).
 *
 * Exports:
 * - `MemberSummary`, `FormerMemberSummary`, `MemberHoldings`: who is in the family and what the removal of one would touch.
 * - `MemberRemoval`: what the removal did.
 * - `memberNotFound`: the refusal for a person who is not in the list.
 * - `memberRepository`: the owner's list, one member's holdings, why a person cannot be removed, the removal, and the mark
 *   that everything after it is done.
 *
 * Key constructs:
 * - Access closes in one transaction and by one fact: the membership row is gone, and every message, press, step and
 *   dispatch already asks for it. Everything the person had is kept, so an invitation brings it back.
 * - The family's shared reminders move to the owner and go on: they are ready-made text. A scenario runs its author's
 *   instructions with its author's rights, so it only stops, and becomes the owner's when the owner starts it again.
 * - The member's row is locked first: their own command that is under way (a call to a connected service holds the row)
 *   ends before their access does.
 * - Every statement names the person. The family's own rows carry the same `family_id`.
 * - Group reminders and schedules belong to their external group and are left alone.
 */
import type { PoolClient } from "pg";

import { AppError } from "../app-error.js";
import { withTransaction } from "../connector-transactions.js";
import { database } from "../database.js";
import type { FamilyRole } from "../family-access.js";
import { recordAuditEvent } from "../live-access-checks.js";
import { type HandedOverReminders, handOverFamilyReminders, SHARED_REMINDER } from "../reminders/reminder-former-author.js";
import { REMINDER_LIVE_STATUSES } from "../reminders/reminder-repository-helpers.js";

interface OwnerScope {
  readonly familyId: string;
  readonly ownerUserId: string;
}

export interface MemberTarget extends OwnerScope {
  readonly memberDisplayName: string;
  readonly memberUserId: string;
}

/** What a member holds that their removal moves, stops or leaves. */
export interface MemberHoldings {
  /** External groups of the family where they have written: their Telegram membership there stays. */
  readonly externalGroups: readonly string[];
  readonly familyGroups: readonly string[];
  /** Shared reminders still ahead, paused ones included: all of them pass to the owner as they are. */
  readonly familyReminders: number;
  readonly familyRemindersPaused: number;
  /** Skills of the family library they wrote; the library keeps them. */
  readonly familySkills: readonly string[];
  /** Their own ones still to come, those set through a private question in the family's group included. */
  readonly personalReminders: number;
  /** Only counted: a person's own scenarios are named to nobody else, the owner included. */
  readonly personalScenarios: number;
  /** Titles of the scenarios of the family's group that still run by the clock. */
  readonly sharedScenarios: readonly string[];
}

export interface MemberSummary {
  readonly displayName: string;
  readonly joinedAt: string;
  readonly memberUserId: string;
  readonly role: FamilyRole;
  readonly username: string | null;
}

export interface FormerMemberSummary {
  /** False: some step after the removal did not finish, and repeating the removal finishes it. */
  readonly cleanupFinished: boolean;
  readonly displayName: string;
  readonly memberUserId: string;
  readonly removedAt: string;
  readonly username: string | null;
}

export interface MemberRemoval {
  /** The person was removed before; only what follows the removal is repeated. */
  readonly alreadyRemoved: boolean;
  readonly familyReminders: HandedOverReminders;
  /** Shared reminders that never got a time: they waited for their author's time zone. */
  readonly familyRemindersDropped: readonly { readonly content: string; readonly localFirstRun: string }[];
  readonly holdings: MemberHoldings;
  readonly telegramUserId: string;
}

export function memberNotFound(): AppError {
  return new AppError(
    "AGENT_MEMBER_NOT_FOUND",
    "Такого участника нет в семье или его имя изменилось. Посмотрите список участников заново и возьмите memberUserId и displayName оттуда. Гости — в разделе guests",
  );
}

async function requireLiveOwner(client: PoolClient, scope: OwnerScope): Promise<void> {
  // Session authorization is a snapshot; a change is made only while the owner role is live.
  const owner = await client.query(
    "SELECT 1 FROM family_memberships WHERE family_id = $1 AND user_id = $2 AND role = 'owner' FOR SHARE",
    [scope.familyId, scope.ownerUserId],
  );
  if (owner.rowCount !== 1) throw new AppError("AGENT_OWNER_REQUIRED", "Это действие доступно только владельцу");
}

async function holdingsOf(client: Pick<PoolClient, "query">, familyId: string, userId: string): Promise<MemberHoldings> {
  const found = await client.query<{
    external_groups: string[]; family_groups: string[]; family_reminders: number; family_reminders_paused: number; family_skills: string[]; personal_reminders: number; personal_scenarios: number; shared_scenarios: string[];
  }>(
    `SELECT
       ARRAY(SELECT chat.title FROM telegram_groups AS chat
              WHERE chat.family_id = $1 AND chat.type = 'external' AND chat.disconnected_at IS NULL AND EXISTS (
                SELECT 1 FROM conversation_participants AS seen
                  JOIN application_conversations AS conversation ON conversation.id = seen.conversation_id
                  JOIN users AS person ON person.telegram_user_id = seen.telegram_user_id
                 WHERE conversation.telegram_group_id = chat.id AND person.id = $2)
              ORDER BY chat.title) AS external_groups,
       ARRAY(SELECT chat.title FROM telegram_groups AS chat
              WHERE chat.family_id = $1 AND chat.type = 'family_private' AND chat.disconnected_at IS NULL ORDER BY chat.title) AS family_groups,
       (SELECT count(*)::integer FROM reminders
         WHERE family_id = $1 AND author_user_id = $2 AND scope = 'family' AND ${SHARED_REMINDER} AND status IN ${REMINDER_LIVE_STATUSES}) AS family_reminders,
       (SELECT count(*)::integer FROM reminders
         WHERE family_id = $1 AND author_user_id = $2 AND scope = 'family' AND ${SHARED_REMINDER} AND status = 'paused') AS family_reminders_paused,
       (SELECT count(*)::integer FROM reminders
         WHERE family_id = $1 AND author_user_id = $2 AND scope <> 'group' AND NOT (scope = 'family' AND ${SHARED_REMINDER})
           AND status IN ('active', 'leased')) AS personal_reminders,
       ARRAY(SELECT name FROM family_skills WHERE family_id = $1 AND author_user_id = $2 ORDER BY name) AS family_skills,
       (SELECT count(*)::integer FROM agent_schedules
         WHERE family_id = $1 AND author_user_id = $2 AND scope = 'personal' AND status IN ('active', 'leased')) AS personal_scenarios,
       ARRAY(SELECT title FROM agent_schedules
              WHERE family_id = $1 AND author_user_id = $2 AND scope = 'family' AND status IN ('active', 'leased') ORDER BY title) AS shared_scenarios`,
    [familyId, userId],
  );
  const row = found.rows[0]!;
  return {
    externalGroups: row.external_groups,
    familyGroups: row.family_groups,
    familyReminders: row.family_reminders,
    familyRemindersPaused: row.family_reminders_paused,
    familySkills: row.family_skills,
    personalReminders: row.personal_reminders,
    personalScenarios: row.personal_scenarios,
    sharedScenarios: row.shared_scenarios,
  };
}

/**
 * Everything of theirs that acts by itself stops here, so no dispatcher finds it without an author. The shared reminders
 * have passed to the owner by now; what the author still holds in the family's group is their own.
 */
async function stopOwnWork(client: PoolClient, familyId: string, userId: string): Promise<void> {
  await client.query(
    `UPDATE reminders SET status = 'paused', updated_at = now()
      WHERE family_id = $1 AND author_user_id = $2 AND scope <> 'group' AND status = 'active'`,
    [familyId, userId],
  );
  // A run under way is cut by the steps after the removal and leaves its schedule paused.
  await client.query(
    `UPDATE agent_schedules
        SET status = CASE WHEN status = 'active' THEN 'paused'::agent_schedule_status ELSE status END,
            pause_requested = status = 'leased', updated_at = now()
      WHERE family_id = $1 AND author_user_id = $2 AND scope <> 'group' AND status IN ('active', 'leased')`,
    [familyId, userId],
  );
}

/**
 * A shared reminder that waited for its author's time zone has no time to go at, and the owner's zone would be a guess: it
 * closes, and the owner is told its text. A personal one waits on in silence, for the person may return in time.
 */
async function dropUnsetFamilyReminders(client: PoolClient, familyId: string, userId: string): Promise<MemberRemoval["familyRemindersDropped"]> {
  const dropped = await client.query<{ content: string; local_first_run: string }>(
    `UPDATE reminder_timezone_waits SET status = 'deleted', resolved_at = now(), next_followup_at = NULL, updated_at = now()
      WHERE family_id = $1 AND author_user_id = $2 AND scope = 'family' AND status = 'waiting'
      RETURNING content, to_char(local_first_run, 'DD.MM.YYYY HH24:MI') AS local_first_run`,
    [familyId, userId],
  );
  return dropped.rows.map((row) => ({ content: row.content, localFirstRun: row.local_first_run }));
}

/** The first answer may have been lost in a crash: until the removal is finished its repeat names them again. */
async function remindersDroppedByUnfinishedRemoval(client: PoolClient, familyId: string, userId: string): Promise<MemberRemoval["familyRemindersDropped"]> {
  const dropped = await client.query<{ content: string; local_first_run: string }>(
    `SELECT wait.content, to_char(wait.local_first_run, 'DD.MM.YYYY HH24:MI') AS local_first_run
       FROM reminder_timezone_waits AS wait
       JOIN former_family_members AS former ON former.family_id = wait.family_id AND former.user_id = wait.author_user_id
      WHERE wait.family_id = $1 AND wait.author_user_id = $2 AND wait.scope = 'family' AND wait.status = 'deleted'
        -- Both times are the removal transaction's own.
        AND wait.resolved_at = former.removed_at AND former.cleaned_up_at IS NULL
      ORDER BY wait.local_first_run, wait.id`,
    [familyId, userId],
  );
  return dropped.rows.map((row) => ({ content: row.content, localFirstRun: row.local_first_run }));
}

/** Why this person cannot be removed, or null; the approval asks it before the owner sees a card. */
async function removalRefusal(client: Pick<PoolClient, "query">, input: Omit<MemberTarget, "ownerUserId">): Promise<AppError | null> {
  const person = (await client.query<{ display_name: string; former: boolean; role: FamilyRole | null }>(
    `SELECT person.display_name,
            (SELECT role FROM family_memberships WHERE family_id = $1 AND user_id = $2) AS role,
            EXISTS (SELECT 1 FROM former_family_members WHERE family_id = $1 AND user_id = $2) AS former
       FROM users AS person WHERE person.id = $2`,
    [input.familyId, input.memberUserId],
  )).rows[0];
  if (person === undefined || person.display_name !== input.memberDisplayName || (person.role === null && !person.former)) return memberNotFound();
  if (person.role === null || person.role === "member") return null;
  return new AppError("AGENT_MEMBER_IS_OWNER", "Владельца и резервного владельца убрать нельзя: без них семьёй некому управлять");
}

export const memberRepository = {
  async removalRefusal(input: Omit<MemberTarget, "ownerUserId">): Promise<AppError | null> {
    return await removalRefusal(database(), input);
  },

  /** Every step after the removal is done; a repeat of the removal says so again. */
  async markCleanedUp(input: { readonly familyId: string; readonly memberUserId: string }): Promise<void> {
    await database().query(
      "UPDATE former_family_members SET cleaned_up_at = now() WHERE family_id = $1 AND user_id = $2 AND cleaned_up_at IS NULL",
      [input.familyId, input.memberUserId],
    );
  },

  async list(scope: OwnerScope): Promise<{ readonly formerMembers: readonly FormerMemberSummary[]; readonly members: readonly MemberSummary[] }> {
    return await withTransaction(async (client) => {
      await requireLiveOwner(client, scope);
      const members = await client.query<{ created_at: Date; display_name: string; role: FamilyRole; telegram_username: string | null; user_id: string }>(
        `SELECT member.user_id::text, member.role, member.created_at, person.display_name, person.telegram_username
           FROM family_memberships AS member JOIN users AS person ON person.id = member.user_id
          WHERE member.family_id = $1 ORDER BY member.created_at, member.user_id`,
        [scope.familyId],
      );
      const former = await client.query<{ cleaned_up: boolean; display_name: string; removed_at: Date; telegram_username: string | null; user_id: string }>(
        `SELECT former.user_id::text, former.removed_at, former.cleaned_up_at IS NOT NULL AS cleaned_up, person.display_name, person.telegram_username
           FROM former_family_members AS former JOIN users AS person ON person.id = former.user_id
          WHERE former.family_id = $1 ORDER BY former.removed_at, former.user_id`,
        [scope.familyId],
      );
      return {
        formerMembers: former.rows.map((row) => ({
          cleanupFinished: row.cleaned_up, displayName: row.display_name, memberUserId: row.user_id, removedAt: row.removed_at.toISOString(), username: row.telegram_username,
        })),
        members: members.rows.map((row) => ({
          displayName: row.display_name, joinedAt: row.created_at.toISOString(), memberUserId: row.user_id, role: row.role, username: row.telegram_username,
        })),
      };
    });
  },

  async holdings(familyId: string, userId: string): Promise<MemberHoldings> {
    return await holdingsOf(database(), familyId, userId);
  },

  async remove(input: MemberTarget): Promise<MemberRemoval> {
    return await withTransaction(async (client) => {
      await requireLiveOwner(client, input);
      // The member's row first: their own command under way holds it until it ends.
      const member = await client.query(
        "SELECT 1 FROM family_memberships WHERE family_id = $1 AND user_id = $2 FOR UPDATE", [input.familyId, input.memberUserId],
      );
      const refusal = await removalRefusal(client, input);
      if (refusal !== null) throw refusal;
      const holdings = await holdingsOf(client, input.familyId, input.memberUserId);
      const telegramUserId = (await client.query<{ telegram_user_id: string }>(
        "SELECT telegram_user_id FROM users WHERE id = $1", [input.memberUserId],
      )).rows[0]!.telegram_user_id;
      if (member.rowCount !== 1) {
        return {
          alreadyRemoved: true,
          familyReminders: { count: 0, heldByQuietHours: [] },
          familyRemindersDropped: await remindersDroppedByUnfinishedRemoval(client, input.familyId, input.memberUserId),
          holdings,
          telegramUserId,
        };
      }
      const familyReminders = await handOverFamilyReminders(client, {
        familyId: input.familyId, formerUserId: input.memberUserId, ownerUserId: input.ownerUserId,
      });
      const familyRemindersDropped = await dropUnsetFamilyReminders(client, input.familyId, input.memberUserId);
      await stopOwnWork(client, input.familyId, input.memberUserId);
      await client.query("DELETE FROM family_memberships WHERE family_id = $1 AND user_id = $2", [input.familyId, input.memberUserId]);
      await client.query(
        `INSERT INTO former_family_members (family_id, user_id, removed_by) VALUES ($1, $2, $3)
         ON CONFLICT (family_id, user_id) DO UPDATE SET removed_at = now(), removed_by = EXCLUDED.removed_by, cleaned_up_at = NULL`,
        [input.familyId, input.memberUserId, input.ownerUserId],
      );
      await recordAuditEvent(client, {
        actorUserId: input.ownerUserId,
        eventType: "member.removed",
        familyId: input.familyId,
        metadata: { familyRemindersHandedOver: familyReminders.count, scenariosPaused: holdings.personalScenarios + holdings.sharedScenarios.length },
        subjectId: input.memberUserId,
      });
      return { alreadyRemoved: false, familyReminders, familyRemindersDropped, holdings, telegramUserId };
    });
  },
};
