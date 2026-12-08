/**
 * Groups the bot was added to that wait for the owner to connect them.
 *
 * Exports:
 * - `WaitingGroup`: one such group as the owner's status shows it.
 * - `RecordWaitingGroupResult`: what keeping a group waiting changed.
 * - `groupCandidateRepository`: keep a group waiting, forget it, list a family's waiting groups.
 *
 * Key constructs:
 * - Only Telegram's own news names the group and who added the bot; nothing comes from a message's text. The
 *   group waits in the family of the person who added the bot, an owner first; a stranger's group is not kept.
 * - News older than what is kept changes nothing, so a redelivered or late event tells no one twice.
 * - A connected group is left out of the list rather than deleted: removing its registration while the bot
 *   stays in the chat makes it wait again.
 */
import { TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED } from "../../config.js";
import { database } from "../database.js";

export interface WaitingGroup {
  addedAt: Date;
  /** The display name of who added the bot. */
  addedBy: string;
  telegramChatId: string;
  telegramChatType: "group" | "supergroup";
  title: string;
}

export type RecordWaitingGroupResult =
  /** `addedBy` names who added the bot, or is null when the family's owner did. */
  | { addedBy: string | null; familyId: string; status: "waiting"; title: string }
  | { status: "unchanged" }
  | { status: "unknown_adder" };

interface AddedEvent {
  actorTelegramUserId: string;
  changedAt: Date;
  chatType: "group" | "supergroup";
  telegramChatId: string;
  title: string;
}

export const groupCandidateRepository = {
  async recordAdded(input: AddedEvent): Promise<RecordWaitingGroupResult> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      // Registration of the same chat takes this lock too.
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [input.telegramChatId, TELEGRAM_GROUP_TRUST_LOCK_HASH_SEED]);
      const adder = await client.query<{ display_name: string; family_id: string; is_owner: boolean; user_id: string }>(
        `SELECT membership.family_id, membership.role = 'owner' AS is_owner, users.id AS user_id, users.display_name
           FROM users
           JOIN family_memberships AS membership ON membership.user_id = users.id
          WHERE users.telegram_user_id = $1
            AND EXISTS (SELECT 1 FROM family_memberships AS owner
                         WHERE owner.family_id = membership.family_id AND owner.role = 'owner')
          ORDER BY membership.role = 'owner' DESC, membership.created_at
          LIMIT 1`,
        [input.actorTelegramUserId],
      );
      const found = adder.rows[0];
      if (!found) {
        await client.query("ROLLBACK");
        return { status: "unknown_adder" };
      }
      const kept = await client.query(
        `INSERT INTO telegram_group_candidates
           (family_id, telegram_chat_id, telegram_chat_type, title, added_by_user_id, added_at)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (telegram_chat_id, family_id) DO UPDATE
            SET telegram_chat_type = EXCLUDED.telegram_chat_type,
                title = EXCLUDED.title,
                added_by_user_id = EXCLUDED.added_by_user_id,
                added_at = EXCLUDED.added_at
          WHERE telegram_group_candidates.added_at < EXCLUDED.added_at`,
        [found.family_id, input.telegramChatId, input.chatType, input.title, found.user_id, input.changedAt],
      );
      await client.query("COMMIT");
      if (!kept.rowCount) return { status: "unchanged" };
      return { addedBy: found.is_owner ? null : found.display_name, familyId: found.family_id, status: "waiting", title: input.title };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async forget(input: { changedAt: Date; telegramChatId: string }): Promise<void> {
    await database().query(
      "DELETE FROM telegram_group_candidates WHERE telegram_chat_id = $1 AND added_at < $2",
      [input.telegramChatId, input.changedAt],
    );
  },

  async listWaiting(familyId: string): Promise<WaitingGroup[]> {
    const result = await database().query<{
      added_at: Date;
      added_by: string;
      telegram_chat_id: string;
      telegram_chat_type: "group" | "supergroup";
      title: string;
    }>(
      `SELECT candidate.telegram_chat_id, candidate.telegram_chat_type, candidate.title, candidate.added_at,
              users.display_name AS added_by
         FROM telegram_group_candidates AS candidate
         JOIN users ON users.id = candidate.added_by_user_id
        WHERE candidate.family_id = $1
          AND NOT EXISTS (SELECT 1 FROM telegram_groups WHERE telegram_groups.telegram_chat_id = candidate.telegram_chat_id)
        ORDER BY candidate.added_at DESC, candidate.telegram_chat_id`,
      [familyId],
    );
    return result.rows.map((row) => ({
      addedAt: row.added_at,
      addedBy: row.added_by,
      telegramChatId: row.telegram_chat_id,
      telegramChatType: row.telegram_chat_type,
      title: row.title,
    }));
  },
};
