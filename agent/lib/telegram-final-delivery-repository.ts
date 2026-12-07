/**
 * Durable no-resend barrier for native Telegram final output.
 *
 * Exports:
 * - `TelegramFinalDeliveryStart`: claimed, replayed, or terminal delivery state.
 * - `telegramFinalDeliveryRepository`: intent, chunk receipt, completion, and ambiguity transitions; whether a
 *   turn's final message began going out. An ambiguity can keep the answer for a resend a person asks for
 *   (#589): the offer is written in the transaction that makes the delivery ambiguous.
 */
import type { PoolClient } from "pg";

import { AppError } from "./app-error.js";
import {
  insertAnswerResendOffer,
  newAnswerResendToken,
} from "./answer-resend/answer-resend-repository.js";
import { database } from "./database.js";
import type { TelegramAnswerResendOfferDraft } from "./telegram-final-delivery.js";
import type { TelegramChatType } from "../runtime/telegram/inbound.js";

export type TelegramFinalDeliveryStart =
  | { deliveryId: string; deliveryToken: string; status: "started" }
  | { messages: Array<{ chatType: TelegramChatType; messageId: string }>; status: "delivered" }
  | { deliveryId: string; diagnosticCode: string; offered: boolean; status: "ambiguous" }
  | { deliveryId: string; diagnosticCode: string; status: "failed" };

function offerInsert(deliveryId: string, draft: TelegramAnswerResendOfferDraft) {
  return { ...draft, deliveryId, token: newAnswerResendToken() };
}

async function hasResendOffer(client: { query: PoolClient["query"] }, deliveryId: string): Promise<boolean> {
  const found = await client.query("SELECT 1 FROM telegram_answer_resend_offers WHERE delivery_id = $1", [deliveryId]);
  return (found.rowCount ?? 0) > 0;
}

export const telegramFinalDeliveryRepository = {
  async start(input: {
    applicationSessionId: string | null;
    chunkCount: number;
    agentSessionId: string;
    agentTurnId: string;
    outputHash: string;
    /** Kept when a crash is found to have cut this delivery's send. */
    resendOffer?: TelegramAnswerResendOfferDraft;
  }): Promise<TelegramFinalDeliveryStart> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      await client.query(
        `INSERT INTO telegram_final_deliveries
           (agent_session_id, agent_turn_id, application_session_id, output_hash, expected_chunk_count)
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (agent_session_id, agent_turn_id) DO NOTHING`,
        [input.agentSessionId, input.agentTurnId, input.applicationSessionId,
          input.outputHash, input.chunkCount],
      );
      const current = await client.query<{
        diagnostic_code: string | null;
        expected_chunk_count: number;
        id: string;
        output_hash: string;
        status: "ambiguous" | "delivered" | "failed" | "pending" | "started";
      }>(
        `SELECT id, output_hash, expected_chunk_count, status, diagnostic_code
         FROM telegram_final_deliveries
         WHERE agent_session_id = $1 AND agent_turn_id = $2 FOR UPDATE`,
        [input.agentSessionId, input.agentTurnId],
      );
      const delivery = current.rows[0]!;
      if (delivery.output_hash !== input.outputHash || delivery.expected_chunk_count !== input.chunkCount) {
        throw new AppError(
          "AGENT_TELEGRAM_FINAL_DELIVERY_REPLAY_MISMATCH",
          "Повтор финального ответа не совпадает с исходной доставкой Telegram",
        );
      }
      if (delivery.status === "delivered") {
        const chunks = await client.query<{
          telegram_chat_type: TelegramChatType;
          telegram_message_id: string;
        }>(
          `SELECT telegram_message_id::text, telegram_chat_type
           FROM telegram_final_delivery_chunks WHERE delivery_id = $1 ORDER BY ordinal`,
          [delivery.id],
        );
        await client.query("COMMIT");
        return {
          messages: chunks.rows.map((row) => ({
            chatType: row.telegram_chat_type,
            messageId: row.telegram_message_id,
          })),
          status: "delivered",
        };
      }
      if (delivery.status === "started") {
        const code = "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS";
        await client.query(
          `UPDATE telegram_final_deliveries
           SET status = 'ambiguous', delivery_token = NULL, diagnostic_code = $2,
               completed_at = now(), updated_at = now() WHERE id = $1`,
          [delivery.id, code],
        );
        if (input.resendOffer !== undefined) await insertAnswerResendOffer(client, offerInsert(delivery.id, input.resendOffer));
        const offered = await hasResendOffer(client, delivery.id);
        await client.query("COMMIT");
        return { deliveryId: delivery.id, diagnosticCode: code, offered, status: "ambiguous" };
      }
      if (delivery.status === "ambiguous") {
        const offered = await hasResendOffer(client, delivery.id);
        await client.query("COMMIT");
        return {
          deliveryId: delivery.id,
          diagnosticCode: delivery.diagnostic_code ?? "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
          offered,
          status: "ambiguous",
        };
      }
      if (delivery.status === "failed") {
        await client.query("COMMIT");
        return {
          deliveryId: delivery.id,
          diagnosticCode: delivery.diagnostic_code ?? "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS",
          status: "failed",
        };
      }
      const started = await client.query<{ id: string; delivery_token: string }>(
        `UPDATE telegram_final_deliveries
         SET status = 'started', delivery_token = gen_random_uuid(), started_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'pending' RETURNING id, delivery_token::text`,
        [delivery.id],
      );
      await client.query("COMMIT");
      return {
        deliveryId: started.rows[0]!.id,
        deliveryToken: started.rows[0]!.delivery_token,
        status: "started",
      };
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  async confirmChunk(input: {
    chatType: TelegramChatType;
    contentHash: string;
    deliveryId: string;
    deliveryToken: string;
    messageId: string;
    ordinal: number;
  }): Promise<void> {
    const result = await database().query(
      `INSERT INTO telegram_final_delivery_chunks
         (delivery_id, ordinal, content_hash, telegram_message_id, telegram_chat_type)
       SELECT id, $3, $4, $5::bigint, $6
       FROM telegram_final_deliveries
       WHERE id = $1 AND status = 'started' AND delivery_token = $2
         AND $3 >= 0 AND $3 < expected_chunk_count`,
      [input.deliveryId, input.deliveryToken, input.ordinal, input.contentHash,
        input.messageId, input.chatType],
    );
    if (!result.rowCount) {
      throw new AppError(
        "AGENT_TELEGRAM_FINAL_DELIVERY_STALE",
        "Подтверждение Telegram относится к устаревшей доставке",
      );
    }
  },

  async complete(deliveryId: string, deliveryToken: string): Promise<void> {
    const result = await database().query(
      `UPDATE telegram_final_deliveries AS delivery
       SET status = 'delivered', delivery_token = NULL, completed_at = now(), updated_at = now()
       WHERE delivery.id = $1 AND delivery.status = 'started' AND delivery.delivery_token = $2
         AND delivery.expected_chunk_count = (
           SELECT count(*) FROM telegram_final_delivery_chunks AS chunk
           WHERE chunk.delivery_id = delivery.id
         )`,
      [deliveryId, deliveryToken],
    );
    if (!result.rowCount) {
      throw new AppError(
        "AGENT_TELEGRAM_FINAL_DELIVERY_INCOMPLETE",
        "Telegram не подтвердил все части финального ответа",
      );
    }
  },

  async fail(
    deliveryId: string,
    deliveryToken: string,
    diagnosticCode: string,
    ambiguous: boolean,
  ): Promise<void> {
    await database().query(
      `UPDATE telegram_final_deliveries
       SET status = $3, delivery_token = NULL, diagnostic_code = $4,
           completed_at = now(), updated_at = now()
       WHERE id = $1 AND status = 'started' AND delivery_token = $2`,
      [deliveryId, deliveryToken, ambiguous ? "ambiguous" : "failed", diagnosticCode],
    );
  },

  /**
   * The send broke in the network: the delivery turns ambiguous and, in the same transaction, the answer
   * is kept for a resend. False when the attempt had already lost its token.
   */
  async failWithResendOffer(
    deliveryId: string,
    deliveryToken: string,
    draft: TelegramAnswerResendOfferDraft,
  ): Promise<boolean> {
    const client = await database().connect();
    try {
      await client.query("BEGIN");
      const failed = await client.query(
        `UPDATE telegram_final_deliveries
         SET status = 'ambiguous', delivery_token = NULL, diagnostic_code = 'AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS',
             completed_at = now(), updated_at = now()
         WHERE id = $1 AND status = 'started' AND delivery_token = $2`,
        [deliveryId, deliveryToken],
      );
      const kept = (failed.rowCount ?? 0) > 0;
      if (kept) await insertAnswerResendOffer(client, offerInsert(deliveryId, draft));
      await client.query("COMMIT");
      return kept;
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  },

  /** Whether any final message of the turn began going out, whatever became of it. */
  async hasDelivery(agentSessionId: string, agentTurnId: string): Promise<boolean> {
    // The outbox's own key: sessions of older releases numbered their turns locally (`turn_0`).
    const result = await database().query(
      "SELECT 1 FROM telegram_final_deliveries WHERE agent_session_id = $1 AND agent_turn_id = $2 LIMIT 1",
      [agentSessionId, agentTurnId],
    );
    return (result.rowCount ?? 0) > 0;
  },
  /** Whether the turn began any tool call, whose effect may then have landed before the turn failed. */
  async startedAnyCall(agentTurnId: string): Promise<boolean> {
    const result = await database().query(
      "SELECT 1 FROM agent_tool_calls WHERE turn_id = $1 AND state IN ('completed', 'unknown', 'intent') LIMIT 1",
      [agentTurnId],
    );
    return (result.rowCount ?? 0) > 0;
  },

  /**
   * Whether the turn's answer may have reached its chat. Nothing did only when no delivery began, or
   * Telegram refused it before any part arrived; delivered, unknown and partly sent answers may have.
   */
  async mayHaveReachedChat(agentTurnId: string): Promise<boolean> {
    const result = await database().query<{ chunks: string; status: string }>(
      `SELECT delivery.status,
              (SELECT count(*) FROM telegram_final_delivery_chunks chunk WHERE chunk.delivery_id = delivery.id) AS chunks
         FROM telegram_final_deliveries delivery WHERE delivery.agent_turn_id = $1`,
      [agentTurnId],
    );
    return result.rows.some((row) => row.status !== "pending" && !(row.status === "failed" && Number(row.chunks) === 0));
  },
};
