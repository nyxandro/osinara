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
 * - Each chat keeps the time of the newest news of the bot there, also after the bot left: news older than that
 *   changes nothing, so a redelivered or late event tells no one twice and never brings back a group the bot
 *   left. Telegram dates news to the second; of two news of one second, the bot leaving wins.
 * - A connected group is left out of the list rather than deleted: removing its registration while the bot
 *   stays in the chat makes it wait again.
 */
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

interface Waiting {
  addedByUserId: string;
  chatType: "group" | "supergroup";
  familyId: string;
  title: string;
}

/**
 * The chat waits in `waiting`, or for no one when it is null, from `changedAt` on. Returns whether this news
 * was newer than what the chat kept: strictly newer, or `orSameSecond` too.
 */
async function keep(telegramChatId: string, changedAt: Date, waiting: Waiting | null, orSameSecond: boolean): Promise<boolean> {
  const newer = orSameSecond ? "<=" : "<";
  const result = await database().query(
    `INSERT INTO telegram_group_candidates
       (telegram_chat_id, bot_membership_changed_at, family_id, telegram_chat_type, title, added_by_user_id)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (telegram_chat_id) DO UPDATE
        SET bot_membership_changed_at = EXCLUDED.bot_membership_changed_at,
            family_id = EXCLUDED.family_id,
            telegram_chat_type = EXCLUDED.telegram_chat_type,
            title = EXCLUDED.title,
            added_by_user_id = EXCLUDED.added_by_user_id
      WHERE telegram_group_candidates.bot_membership_changed_at ${newer} EXCLUDED.bot_membership_changed_at`,
    [telegramChatId, changedAt, waiting?.familyId ?? null, waiting?.chatType ?? null, waiting?.title ?? null, waiting?.addedByUserId ?? null],
  );
  return result.rowCount === 1;
}

export const groupCandidateRepository = {
  async recordAdded(input: AddedEvent): Promise<RecordWaitingGroupResult> {
    const adder = await database().query<{ display_name: string; family_id: string; is_owner: boolean; user_id: string }>(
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
      // Kept as news without a family: a family's older news of adding the bot must not override it.
      return await keep(input.telegramChatId, input.changedAt, null, false) ? { status: "unknown_adder" } : { status: "unchanged" };
    }
    const waiting = { addedByUserId: found.user_id, chatType: input.chatType, familyId: found.family_id, title: input.title };
    if (!await keep(input.telegramChatId, input.changedAt, waiting, false)) return { status: "unchanged" };
    return { addedBy: found.is_owner ? null : found.display_name, familyId: found.family_id, status: "waiting", title: input.title };
  },

  /** From `changedAt` on the chat waits for no one: the bot left it, or nobody can be named as adding it. */
  async forget(input: { changedAt: Date; telegramChatId: string }): Promise<void> {
    await keep(input.telegramChatId, input.changedAt, null, true);
  },

  async listWaiting(familyId: string): Promise<WaitingGroup[]> {
    const result = await database().query<{
      added_at: Date;
      added_by: string;
      telegram_chat_id: string;
      telegram_chat_type: "group" | "supergroup";
      title: string;
    }>(
      `SELECT candidate.telegram_chat_id, candidate.telegram_chat_type, candidate.title,
              candidate.bot_membership_changed_at AS added_at, users.display_name AS added_by
         FROM telegram_group_candidates AS candidate
         JOIN users ON users.id = candidate.added_by_user_id
        WHERE candidate.family_id = $1
          AND NOT EXISTS (SELECT 1 FROM telegram_groups WHERE telegram_groups.telegram_chat_id = candidate.telegram_chat_id)
        ORDER BY candidate.bot_membership_changed_at DESC, candidate.telegram_chat_id`,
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
