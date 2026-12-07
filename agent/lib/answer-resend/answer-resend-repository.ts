/**
 * Durable state of resend offers for final answers whose Telegram send broke in the network (#589).
 *
 * Exports:
 * - `newAnswerResendToken`: the random token a button carries.
 * - `insertAnswerResendOffer`: the offer, inside the transaction that marks its delivery ambiguous.
 * - `answerResendRepository`: the notice's claim and outcome, a press's claim and outcome, the purge.
 *
 * Key constructs:
 * - Time is the database's `now()`: leases and the offer's day are judged by one clock.
 * - A press is decided once: its Telegram update is recorded in the transaction of its decision, whatever
 *   the decision was. The arrival step and the chat queue both offer the same press; whichever comes
 *   second, or a replay after a crash, finds it decided and does nothing.
 * - A lease that outlived its process is not a failure of the press: the next press takes the offer. A
 *   running resend renews its lease, so a long upload keeps it.
 * - An offer that reached its end keeps no answer: the text of a resent, refused or expired answer is
 *   dropped at once rather than with the row a day later.
 */
import { randomBytes } from "node:crypto";

import type { PoolClient } from "pg";

import { database } from "../database.js";
import {
  ANSWER_RESEND_NOTICE_LEASE_SECONDS,
  ANSWER_RESEND_OFFER_LIFETIME_HOURS,
  ANSWER_RESEND_PRESS_LEASE_SECONDS,
  ANSWER_RESEND_RETENTION_AFTER_EXPIRY_HOURS,
} from "./answer-resend-config.js";

const TOKEN_BYTES = 16;
const NOTICE_LEASE_LOST_CODE = "AGENT_TELEGRAM_RESEND_NOTICE_FAILED";

export function newAnswerResendToken(): string {
  return randomBytes(TOKEN_BYTES).toString("base64url");
}

export interface AnswerResendOfferInsert {
  readonly deliveryId: string;
  readonly deliveryInput: unknown;
  readonly formatVersion: number;
  readonly messageThreadId: string | null;
  readonly telegramChatId: string;
  readonly token: string;
}

/** Returns whether a new offer was created; an ambiguous delivery already holding one keeps it. */
export async function insertAnswerResendOffer(
  client: Pick<PoolClient, "query">,
  input: AnswerResendOfferInsert,
): Promise<boolean> {
  const inserted = await client.query(
    `INSERT INTO telegram_answer_resend_offers
       (delivery_id, token, telegram_chat_id, message_thread_id, format_version, delivery_input, expires_at)
     VALUES ($1, $2, $3::bigint, $4::bigint, $5, $6::json, now() + make_interval(hours => $7))
     ON CONFLICT (delivery_id) DO NOTHING`,
    [input.deliveryId, input.token, input.telegramChatId, input.messageThreadId, input.formatVersion,
      JSON.stringify(input.deliveryInput), ANSWER_RESEND_OFFER_LIFETIME_HOURS],
  );
  return (inserted.rowCount ?? 0) > 0;
}

export interface AnswerResendNoticeClaim {
  readonly createdAt: Date;
  readonly deliveryInput: unknown;
  readonly formatVersion: number;
  readonly id: string;
  readonly leaseToken: string;
  readonly messageThreadId: string | null;
  readonly telegramChatId: string;
  readonly token: string;
}

export interface AnswerResendPress {
  /** The message the button was pressed under. */
  readonly messageId: string;
  readonly telegramChatId: string;
  readonly token: string;
  readonly updateId: string;
}

export interface ClaimedAnswerResend {
  readonly attempts: number;
  readonly deliveryInput: unknown;
  readonly formatVersion: number;
  readonly id: string;
  readonly leaseToken: string;
  readonly messageThreadId: string | null;
  readonly noticeMessageId: string;
  readonly telegramChatId: string;
}

export type AnswerResendClaim =
  | { readonly status: "claimed"; readonly offer: ClaimedAnswerResend }
  /** This very press was already decided (by the arrival step, or before a crash). */
  | { readonly status: "decided" }
  /** Another press is sending the answer right now. */
  | { readonly status: "in_progress" }
  /** The notice is being recorded: its button was pressed in the instant before the bot saw it delivered. */
  | { readonly status: "not_ready" }
  | { readonly status: "failed"; readonly diagnosticCode: string | null }
  | { readonly status: "expired" | "resent" | "unknown" };

export type AnswerResendOutcome =
  | { readonly status: "resent" }
  | { readonly status: "offered" | "failed"; readonly diagnosticCode: string };

interface OfferRow {
  attempts: number;
  current_update_id: string | null;
  delivery_id: string;
  delivery_input: unknown;
  diagnostic_code: string | null;
  expired: boolean;
  format_version: number;
  id: string;
  lease_live: boolean;
  message_thread_id: string | null;
  notice_message_id: string | null;
  status: string;
  telegram_chat_id: string;
}

async function inTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

/** Records the press; false when it was already decided. Commits with the decision, or not at all. */
async function recordPressIn(client: Pick<PoolClient, "query">, updateId: string, token: string): Promise<boolean> {
  const recorded = await client.query(
    "INSERT INTO telegram_answer_resend_presses (update_id, token) VALUES ($1::bigint, $2) ON CONFLICT (update_id) DO NOTHING",
    [updateId, token],
  );
  return (recorded.rowCount ?? 0) > 0;
}

/** Whether the attempt of the offer's last press reached Telegram, by its own outbox barrier. */
async function previousAttemptDelivered(client: PoolClient, offer: OfferRow): Promise<boolean> {
  if (offer.current_update_id === null) return false;
  const delivered = await client.query(
    `SELECT 1
       FROM telegram_final_deliveries original
       JOIN telegram_final_deliveries attempt
         ON attempt.agent_session_id = original.agent_session_id
        AND attempt.agent_turn_id = original.agent_turn_id || '/resend/' || $2
      WHERE original.id = $1 AND attempt.status = 'delivered'`,
    [offer.delivery_id, offer.current_update_id],
  );
  return (delivered.rowCount ?? 0) > 0;
}

async function claimPress(client: PoolClient, press: AnswerResendPress): Promise<AnswerResendClaim> {
  if (!await recordPressIn(client, press.updateId, press.token)) return { status: "decided" };
  const found = await client.query<OfferRow>(
    `SELECT id, delivery_id, status, telegram_chat_id::text, message_thread_id::text, notice_message_id::text,
            current_update_id::text, attempts, format_version, delivery_input, diagnostic_code,
            expires_at <= now() AS expired, coalesce(lease_expires_at > now(), false) AS lease_live
       FROM telegram_answer_resend_offers WHERE token = $1 FOR UPDATE`,
    [press.token],
  );
  const offer = found.rows[0];
  if (!offer || offer.telegram_chat_id !== press.telegramChatId) return { status: "unknown" };
  if (offer.notice_message_id !== null && offer.notice_message_id !== press.messageId) return { status: "unknown" };
  if (offer.status === "failed") return { diagnosticCode: offer.diagnostic_code, status: "failed" };
  if (offer.status === "resent" || offer.status === "expired") return { status: offer.status };
  if (offer.status === "resending" && offer.lease_live) return { status: "in_progress" };
  // A press whose process died after Telegram confirmed the answer, or whose "resent" was not stored:
  // its attempt's barrier says delivered, and a new press must not send the answer again.
  if (offer.status === "resending" && await previousAttemptDelivered(client, offer)) {
    await client.query(
      `UPDATE telegram_answer_resend_offers
          SET status = 'resent', diagnostic_code = NULL, lease_token = NULL, lease_expires_at = NULL,
              delivery_input = 'null'::json, updated_at = now()
        WHERE id = $1`,
      [offer.id],
    );
    return { status: "resent" };
  }
  if (offer.status === "notice_pending" || offer.status === "notice_sending") return { status: "not_ready" };
  if (offer.expired) {
    await client.query(
      `UPDATE telegram_answer_resend_offers
          SET status = 'expired', lease_token = NULL, lease_expires_at = NULL, delivery_input = 'null'::json,
              notice_message_id = coalesce(notice_message_id, $2::bigint), updated_at = now()
        WHERE id = $1`,
      [offer.id, press.messageId],
    );
    return { status: "expired" };
  }
  // `offered`, `notice_failed` (the notice did arrive after all) or a resend whose process died.
  const claimed = await client.query<{ lease_token: string; attempts: number; notice_message_id: string }>(
    `UPDATE telegram_answer_resend_offers
        SET status = 'resending', current_update_id = $2::bigint, attempts = attempts + 1,
            notice_message_id = coalesce(notice_message_id, $3::bigint), diagnostic_code = NULL,
            lease_token = gen_random_uuid(), lease_expires_at = now() + make_interval(secs => $4),
            updated_at = now()
      WHERE id = $1
      RETURNING lease_token::text, attempts, notice_message_id::text`,
    [offer.id, press.updateId, press.messageId, ANSWER_RESEND_PRESS_LEASE_SECONDS],
  );
  const row = claimed.rows[0]!;
  return {
    offer: {
      attempts: row.attempts,
      deliveryInput: offer.delivery_input,
      formatVersion: offer.format_version,
      id: offer.id,
      leaseToken: row.lease_token,
      messageThreadId: offer.message_thread_id,
      noticeMessageId: row.notice_message_id,
      telegramChatId: offer.telegram_chat_id,
    },
    status: "claimed",
  };
}

export const answerResendRepository = {
  /** Offers whose notice is due; each is leased for one send. */
  async claimNotices(limit: number): Promise<AnswerResendNoticeClaim[]> {
    const claimed = await database().query<{
      created_at: Date; delivery_input: unknown; format_version: number; id: string; lease_token: string;
      message_thread_id: string | null; telegram_chat_id: string; token: string;
    }>(
      `UPDATE telegram_answer_resend_offers AS offer
          SET status = 'notice_sending', lease_token = gen_random_uuid(),
              lease_expires_at = now() + make_interval(secs => $2), updated_at = now()
        WHERE offer.id IN (
          SELECT id FROM telegram_answer_resend_offers
           WHERE status = 'notice_pending' AND expires_at > now()
             AND (notice_not_before IS NULL OR notice_not_before <= now())
           ORDER BY created_at LIMIT $1 FOR UPDATE SKIP LOCKED
        )
      RETURNING offer.id, offer.token, offer.telegram_chat_id::text, offer.message_thread_id::text,
                offer.format_version, offer.delivery_input, offer.created_at, offer.lease_token::text`,
      [limit, ANSWER_RESEND_NOTICE_LEASE_SECONDS],
    );
    return claimed.rows.map((row) => ({
      createdAt: row.created_at,
      deliveryInput: row.delivery_input,
      formatVersion: row.format_version,
      id: row.id,
      leaseToken: row.lease_token,
      messageThreadId: row.message_thread_id,
      telegramChatId: row.telegram_chat_id,
      token: row.token,
    }));
  },

  /**
   * Notices whose send outlived its lease: the process died mid-send, so the notice may or may not have
   * arrived and is not sent again. Returns the offers so failed, for the log.
   */
  async failStaleNotices(): Promise<string[]> {
    const failed = await database().query<{ id: string }>(
      `UPDATE telegram_answer_resend_offers
          SET status = 'notice_failed', diagnostic_code = $1, lease_token = NULL, lease_expires_at = NULL,
              updated_at = now()
        WHERE status = 'notice_sending' AND lease_expires_at <= now()
      RETURNING id`,
      [NOTICE_LEASE_LOST_CODE],
    );
    return failed.rows.map((row) => row.id);
  },

  async markOffered(id: string, leaseToken: string, noticeMessageId: string): Promise<boolean> {
    const result = await database().query(
      `UPDATE telegram_answer_resend_offers
          SET status = 'offered', notice_message_id = $3::bigint, lease_token = NULL, lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'notice_sending' AND lease_token = $2`,
      [id, leaseToken, noticeMessageId],
    );
    return (result.rowCount ?? 0) > 0;
  },

  /** Telegram asked to wait: the notice goes again on the first tick after `notBefore`. */
  async deferNotice(id: string, leaseToken: string, notBefore: Date): Promise<boolean> {
    const result = await database().query(
      `UPDATE telegram_answer_resend_offers
          SET status = 'notice_pending', notice_not_before = $3, lease_token = NULL, lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'notice_sending' AND lease_token = $2`,
      [id, leaseToken, notBefore],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async markNoticeFailed(id: string, leaseToken: string, diagnosticCode: string): Promise<boolean> {
    const result = await database().query(
      `UPDATE telegram_answer_resend_offers
          SET status = 'notice_failed', diagnostic_code = $3, lease_token = NULL, lease_expires_at = NULL,
              updated_at = now()
        WHERE id = $1 AND status = 'notice_sending' AND lease_token = $2`,
      [id, leaseToken, diagnosticCode],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async claimResend(press: AnswerResendPress): Promise<AnswerResendClaim> {
    return await inTransaction((client) => claimPress(client, press));
  },

  /**
   * Records a press that names no offer it could claim (a malformed button, a press without its
   * message); false when it was already decided, so it is answered once.
   */
  async recordPress(updateId: string, token: string): Promise<boolean> {
    return await recordPressIn(database(), updateId, token);
  },

  /** A running resend's sign of life; false when its lease was already lost. */
  async renewResend(id: string, leaseToken: string): Promise<boolean> {
    const result = await database().query(
      `UPDATE telegram_answer_resend_offers
          SET lease_expires_at = now() + make_interval(secs => $3), updated_at = now()
        WHERE id = $1 AND status = 'resending' AND lease_token = $2`,
      [id, leaseToken, ANSWER_RESEND_PRESS_LEASE_SECONDS],
    );
    return (result.rowCount ?? 0) > 0;
  },

  /** Ends the press's attempt; false when its lease was lost to a later press. */
  async finishResend(id: string, leaseToken: string, outcome: AnswerResendOutcome): Promise<boolean> {
    const result = await database().query(
      `UPDATE telegram_answer_resend_offers
          SET status = $3, diagnostic_code = $4, lease_token = NULL, lease_expires_at = NULL, updated_at = now(),
              delivery_input = CASE WHEN $3 = 'offered' THEN delivery_input ELSE 'null'::json END
        WHERE id = $1 AND status = 'resending' AND lease_token = $2`,
      [id, leaseToken, outcome.status, outcome.status === "resent" ? null : outcome.diagnosticCode],
    );
    return (result.rowCount ?? 0) > 0;
  },

  /** Erases offers a day past their expiry, with the answers they hold, and the presses of that age. */
  async purgeExpired(): Promise<number> {
    const result = await database().query(
      `DELETE FROM telegram_answer_resend_offers
        WHERE expires_at < now() - make_interval(hours => $1)`,
      [ANSWER_RESEND_RETENTION_AFTER_EXPIRY_HOURS],
    );
    await database().query(
      "DELETE FROM telegram_answer_resend_presses WHERE decided_at < now() - make_interval(hours => $1)",
      [ANSWER_RESEND_OFFER_LIFETIME_HOURS + ANSWER_RESEND_RETENTION_AFTER_EXPIRY_HOURS],
    );
    return result.rowCount ?? 0;
  },
};
