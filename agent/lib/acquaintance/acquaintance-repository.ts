/**
 * PostgreSQL state of getting acquainted with a new person (#660).
 *
 * Exports:
 * - `AcquaintancePerson`: the verified person of a private chat.
 * - `acquaintanceRepository`: the state one turn sees, the permission to raise a topic, whether a turn raised one, the
 *   end, and the claim of the welcome.
 *
 * Key constructs:
 * - The code, not the model, decides when something may be added (the owner's decision of 01.01.2027): one addition per
 *   conversation, a new conversation begins after three hours without a word from the person. The model decides what
 *   to add and whether the moment fits.
 * - Nothing may be added before the agent has answered this person once: the first answer is about their request.
 * - It lasts 30 days from the day they first came, and for a person it began with (a welcome or a question) at least
 *   five conversations: whoever wrote once and came back a month later is still new, while a member who has long used
 *   only the family group is not. `users.created_at` survives a removal, so a returned person is not new again.
 * - Once it is over, that is written down: every private turn of every person asks, before each model step, and for the
 *   ones who are not new the answer must cost one lookup by key.
 * - A refusal is an ordinary answer, not an error: the person must never hear of a failure because of it.
 * - `raise` checks everything again under the lock of the person's row: two turns at once get one permission. A call
 *   repeated after a crash finds its own step. The step is written before the words go out: a question that never
 *   reached the person counts as asked, so every failure leads to silence and never to a repeated question.
 */
import type { PoolClient } from "pg";

import { database } from "../database.js";
import { loadGuestAccessPolicy } from "../guests/guest-repository.js";
import { voiceTranscriptionModel } from "../model-registry.js";
import type { AcquaintanceState, RaisedTopic } from "./acquaintance-block.js";
import { type AcquaintanceFacts, availableTopics } from "./acquaintance-topics.js";

const ACQUAINTANCE_DAYS = 30;
const ACQUAINTANCE_MIN_CONVERSATIONS = 5;
const CONVERSATION_GAP_HOURS = 3;
/** Whoever has written this much is not new, however few conversations it took; it also bounds the count. */
const NEWCOMER_MESSAGES_MAX = 300;
const DAY_MILLISECONDS = 24 * 60 * 60 * 1_000;
const NO_TOOLS: ReadonlySet<string> = new Set();

export interface AcquaintancePerson {
  readonly familyId: string;
  readonly telegramChatId: string;
  readonly userId: string;
}

type Queryable = Pick<PoolClient, "query">;

interface PersonRow {
  answered: boolean;
  /** The acquaintance began with a welcome or a question, rather than before there was one. */
  begun: boolean;
  conversations: number;
  has_background_task: boolean;
  has_reminder: boolean;
  has_scenario: boolean;
  joined_at: Date;
  known_facts: number;
  last_conversation_at: Date | null;
  messages: number;
  owns_skill: boolean;
  sent_file: boolean;
  sent_photo: boolean;
  sent_voice: boolean;
  timezone_settled: boolean;
}

/** Everything known of the person's use of the agent, in one read; null for an unknown person. */
async function personRow(client: Queryable, person: AcquaintancePerson): Promise<PersonRow | null> {
  const result = await client.query<PersonRow>(
    `WITH chat AS (
       SELECT id FROM application_conversations WHERE telegram_chat_id = $2 AND owner_user_id = $1
     ), written AS (
       -- The newest messages are enough: whoever has more is not new.
       SELECT message.sent_at, message.sequence_id, message.message_kind FROM telegram_group_messages message
         JOIN chat ON chat.id = message.conversation_id
        WHERE NOT message.sender_is_bot ORDER BY message.sequence_id DESC LIMIT ${NEWCOMER_MESSAGES_MAX}
     ), begun AS (
       SELECT sent_at, sent_at - lag(sent_at) OVER (ORDER BY sequence_id) AS silence FROM written
     ), conversations AS (
       SELECT count(*)::integer AS number, max(sent_at) AS last_at FROM begun
        WHERE silence IS NULL OR silence >= make_interval(hours => ${CONVERSATION_GAP_HOURS})
     )
     SELECT person.created_at AS joined_at,
            EXISTS (SELECT 1 FROM acquaintances WHERE user_id = $1) AS begun,
            conversations.number AS conversations, conversations.last_at AS last_conversation_at,
            (SELECT count(*)::integer FROM written) AS messages,
            EXISTS (SELECT 1 FROM written WHERE message_kind = 'document') AS sent_file,
            EXISTS (SELECT 1 FROM written WHERE message_kind = 'photo') AS sent_photo,
            EXISTS (SELECT 1 FROM written WHERE message_kind = 'voice') AS sent_voice,
            EXISTS (SELECT 1 FROM agent_turns turn
                      JOIN agent_session_state state ON state.session_id = turn.session_id
                      JOIN conversation_sessions session ON session.id = state.application_session_id
                     WHERE session.owner_user_id = $1 AND session.scope = 'personal'
                       AND turn.kind = 'conversation' AND turn.status = 'completed') AS answered,
            (EXISTS (SELECT 1 FROM reminders WHERE author_user_id = $1)
              OR EXISTS (SELECT 1 FROM reminder_timezone_waits WHERE author_user_id = $1 AND status = 'waiting')) AS has_reminder,
            EXISTS (SELECT 1 FROM agent_schedules WHERE author_user_id = $1 AND execution_context = 'isolated') AS has_scenario,
            EXISTS (SELECT 1 FROM background_tasks WHERE author_user_id = $1) AS has_background_task,
            EXISTS (SELECT 1 FROM family_skills WHERE author_user_id = $1) AS owns_skill,
            (EXISTS (SELECT 1 FROM user_notification_settings WHERE user_id = $1)
              OR EXISTS (SELECT 1 FROM reminder_timezone_waits WHERE author_user_id = $1 AND status = 'waiting')) AS timezone_settled,
            (SELECT count(*)::integer FROM memory_items
              WHERE owner_user_id = $1 AND scope = 'personal' AND claim_status = 'active')
              + coalesce((SELECT cardinality(array_remove(regexp_split_to_array(notes.content, '\\s*\\n\\s*'), ''))
                            FROM behavior_preferences notes JOIN chat ON chat.id = notes.conversation_id), 0) AS known_facts
       FROM users person CROSS JOIN conversations WHERE person.id = $1`,
    [person.userId, person.telegramChatId],
  );
  return result.rows[0] ?? null;
}

async function raisedTopics(client: Queryable, userId: string): Promise<readonly RaisedTopic[]> {
  const result = await client.query<{ about: string; raised_at: Date; topic: string }>(
    "SELECT topic, about, raised_at FROM acquaintance_steps WHERE user_id = $1 ORDER BY raised_at, id", [userId],
  );
  return result.rows.map((row) => ({ about: row.about, raisedAt: row.raised_at, topic: row.topic }));
}

async function isOver(client: Queryable, userId: string): Promise<boolean> {
  return (await client.query("SELECT 1 FROM acquaintances WHERE user_id = $1 AND ended_at IS NOT NULL", [userId])).rowCount !== 0;
}

async function readState(client: Queryable, person: AcquaintancePerson, now: Date): Promise<AcquaintanceState | null> {
  if (await isOver(client, person.userId)) return null;
  const row = await personRow(client, person);
  if (row === null) return null;
  const daysHere = (now.getTime() - row.joined_at.getTime()) / DAY_MILLISECONDS;
  const enough = !row.begun || row.conversations >= ACQUAINTANCE_MIN_CONVERSATIONS || row.messages >= NEWCOMER_MESSAGES_MAX;
  if (daysHere >= ACQUAINTANCE_DAYS && enough) {
    await end(client, person.userId, "finished", now);
    return null;
  }

  const raised = await raisedTopics(client, person.userId);
  const last = raised.at(-1);
  const allowed = row.answered &&
    (last === undefined || (row.last_conversation_at !== null && row.last_conversation_at > last.raisedAt));
  if (!allowed) return { available: null, raised };
  const facts: AcquaintanceFacts = {
    daysHere,
    disabledTools: (await loadGuestAccessPolicy(person.familyId, client))?.disabledTools ?? NO_TOOLS,
    hasBackgroundTask: row.has_background_task,
    hasReminder: row.has_reminder,
    hasScenario: row.has_scenario,
    knownFacts: row.known_facts,
    ownsSkill: row.owns_skill,
    sentFile: row.sent_file,
    sentPhoto: row.sent_photo,
    sentVoice: row.sent_voice,
    timezoneSettled: row.timezone_settled,
    voiceRecognition: voiceTranscriptionModel !== null,
  };
  const available = availableTopics(facts, new Set(raised.map(({ topic }) => topic)));
  return { available: available.length === 0 ? null : available, raised };
}

async function end(client: Queryable, userId: string, reason: "declined" | "finished", now: Date): Promise<void> {
  await client.query(
    `INSERT INTO acquaintances (user_id, ended_at, end_reason) VALUES ($1, $2, $3)
     ON CONFLICT (user_id) DO UPDATE SET ended_at = EXCLUDED.ended_at, end_reason = EXCLUDED.end_reason
       WHERE acquaintances.ended_at IS NULL`,
    [userId, now, reason],
  );
}

export const acquaintanceRepository = {
  /** What a turn with this person sees, or null when they are not getting acquainted. */
  async load(person: AcquaintancePerson, now: Date): Promise<AcquaintanceState | null> {
    return await readState(database(), person, now);
  },

  /** Records that the turn raises a topic; false when it may not. */
  async raise(
    person: AcquaintancePerson,
    input: { readonly about: string; readonly callId: string; readonly topic: string; readonly turnId: string },
    now: Date,
  ): Promise<boolean> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT 1 FROM users WHERE id = $1 FOR NO KEY UPDATE", [person.userId]);
      const own = await client.query<{ call_id: string }>("SELECT call_id FROM acquaintance_steps WHERE agent_turn_id = $1", [input.turnId]);
      if (own.rows[0]?.call_id !== input.callId) {
        const state = own.rows.length > 0 ? null : await readState(client, person, now);
        if (state?.available?.some(({ id }) => id === input.topic) !== true) {
          await client.query("ROLLBACK");
          return false;
        }
        await client.query("INSERT INTO acquaintances (user_id) VALUES ($1) ON CONFLICT (user_id) DO NOTHING", [person.userId]);
        await client.query(
          "INSERT INTO acquaintance_steps (user_id, topic, about, agent_turn_id, call_id, raised_at) VALUES ($1, $2, $3, $4, $5, $6)",
          [person.userId, input.topic, input.about, input.turnId, input.callId, now],
        );
      }
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  /** Whether the answer of this turn carries a question or a tip for a new person. */
  async raisedInTurn(agentTurnId: string): Promise<boolean> {
    return (await database().query("SELECT 1 FROM acquaintance_steps WHERE agent_turn_id = $1", [agentTurnId])).rowCount !== 0;
  },

  /** The person asked not to be asked: it ends for good. */
  async stop(userId: string, now: Date): Promise<void> {
    await end(database(), userId, "declined", now);
  },

  /**
   * Whether the owner had closed this person's access before and gave it back, from what is stored: a crash between the
   * access and the welcome leaves nobody else to tell it. A new guest's account and membership share one instant.
   */
  async hasReturned(userId: string): Promise<boolean> {
    return (await database().query<{ returned: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM audit_events WHERE event_type = 'member.removed' AND subject_id = $1)
           OR EXISTS (SELECT 1 FROM guest_accounts guest JOIN family_memberships membership ON membership.user_id = guest.user_id
                       WHERE guest.user_id = $1 AND membership.created_at > guest.created_at) AS returned`,
      [userId],
    )).rows[0]!.returned;
  },

  /**
   * True for the one who sends the welcome: once for each time the person was let in, and only within a day of it, so
   * an old link tapped again greets nobody. Taken before the send: a crash in between loses it and never repeats it. The
   * welcome of a returned person ends the acquaintance with it, for they are not new.
   */
  async claimWelcome(userId: string, now: Date, options: { readonly returned: boolean }): Promise<boolean> {
    const result = await database().query(
      `INSERT INTO acquaintances (user_id, welcomed_at, ended_at, end_reason)
       SELECT user_id, $2, CASE WHEN $3 THEN $2::timestamptz END, CASE WHEN $3 THEN 'returned' END
         FROM family_memberships WHERE user_id = $1 AND created_at > $2::timestamptz - interval '1 day'
       ON CONFLICT (user_id) DO UPDATE SET welcomed_at = EXCLUDED.welcomed_at,
           ended_at = coalesce(acquaintances.ended_at, EXCLUDED.ended_at),
           end_reason = coalesce(acquaintances.end_reason, EXCLUDED.end_reason)
         WHERE acquaintances.welcomed_at IS NULL
            OR acquaintances.welcomed_at < (SELECT created_at FROM family_memberships WHERE user_id = EXCLUDED.user_id)`,
      [userId, now, options.returned],
    );
    return result.rowCount === 1;
  },

  /** Whether Telegram confirmed a welcome since the person was last let in: a taken one may have been lost in a crash. */
  async welcomeConfirmed(userId: string): Promise<boolean> {
    return (await database().query(
      `SELECT 1 FROM proactive_deliveries delivery JOIN family_memberships membership ON membership.user_id = $1
        WHERE delivery.source_kind = 'welcome' AND delivery.source_id = $1 AND delivery.delivered_at >= membership.created_at LIMIT 1`,
      [userId],
    )).rowCount !== 0;
  },
};
