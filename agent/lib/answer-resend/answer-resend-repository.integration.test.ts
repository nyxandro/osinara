/**
 * Resend offers for broken answers in PostgreSQL (#589).
 *
 * Constructs covered:
 * - One offer per ambiguous delivery; the notice is claimed once, deferred by a rate limit, failed
 *   when its process died.
 * - A press is decided once per Telegram update; a second press waits for the first; a press after a
 *   dead process takes the offer again; a press after a day expires it.
 * - Offers are erased a day after they expire.
 */
import { randomUUID } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import {
  answerResendRepository,
  insertAnswerResendOffer,
  newAnswerResendToken,
} from "./answer-resend-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const suite = enabled ? describe : describe.skip;
const CHAT = "-1001234";

async function ambiguousDelivery(): Promise<string> {
  const row = await database().query<{ id: string }>(
    `INSERT INTO telegram_final_deliveries
       (agent_session_id, agent_turn_id, output_hash, expected_chunk_count, status, started_at, completed_at,
        diagnostic_code)
     VALUES ($1, $2, $3, 1, 'ambiguous', now(), now(), 'AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS')
     RETURNING id`,
    [`wrun_${randomUUID()}`, `turn_${randomUUID()}`, "a".repeat(64)],
  );
  return row.rows[0]!.id;
}

async function offer(): Promise<{ deliveryId: string; token: string }> {
  const deliveryId = await ambiguousDelivery();
  const token = newAnswerResendToken();
  await insertAnswerResendOffer(database(), {
    deliveryId,
    deliveryInput: { message: "Ответ" },
    formatVersion: 1,
    messageThreadId: null,
    telegramChatId: CHAT,
    token,
  });
  return { deliveryId, token };
}

async function offered(): Promise<{ deliveryId: string; token: string }> {
  const created = await offer();
  const [notice] = await answerResendRepository.claimNotices(10);
  await answerResendRepository.markOffered(notice!.id, notice!.leaseToken, "500");
  return created;
}

async function status(token: string): Promise<Record<string, unknown>> {
  const row = await database().query(
    `SELECT status, attempts, current_update_id::text, notice_message_id::text, diagnostic_code,
            delivery_input::text AS delivery_input
       FROM telegram_answer_resend_offers WHERE token = $1`,
    [token],
  );
  return row.rows[0]!;
}

suite("answer resend offers", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_final_deliveries, telegram_answer_resend_presses CASCADE");
  });
  afterAll(closeDatabase);

  it("keeps one offer per ambiguous delivery", async () => {
    const { deliveryId } = await offer();
    const again = await insertAnswerResendOffer(database(), {
      deliveryId, deliveryInput: {}, formatVersion: 1, messageThreadId: null, telegramChatId: CHAT,
      token: newAnswerResendToken(),
    });
    expect(again).toBe(false);
    expect((await database().query("SELECT count(*)::int AS n FROM telegram_answer_resend_offers")).rows[0]).toEqual({ n: 1 });
  });

  it("claims a notice once, and the offer turns offered with the notice's message", async () => {
    const { token } = await offer();
    const first = await answerResendRepository.claimNotices(10);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ deliveryInput: { message: "Ответ" }, telegramChatId: CHAT, token });
    expect(await answerResendRepository.claimNotices(10)).toEqual([]);
    expect(await answerResendRepository.markOffered(first[0]!.id, first[0]!.leaseToken, "500")).toBe(true);
    expect(await status(token)).toMatchObject({ notice_message_id: "500", status: "offered" });
  });

  it("waits out Telegram's rate limit before the notice goes again", async () => {
    const { token } = await offer();
    const [notice] = await answerResendRepository.claimNotices(10);
    await answerResendRepository.deferNotice(notice!.id, notice!.leaseToken, new Date(Date.now() + 60_000));
    expect(await answerResendRepository.claimNotices(10)).toEqual([]);
    await database().query("UPDATE telegram_answer_resend_offers SET notice_not_before = now() - interval '1 second'");
    expect(await answerResendRepository.claimNotices(10)).toHaveLength(1);
    expect(await status(token)).toMatchObject({ status: "notice_sending" });
  });

  it("fails a notice whose sending process died, and does not send it again", async () => {
    const { token } = await offer();
    await answerResendRepository.claimNotices(10);
    await database().query("UPDATE telegram_answer_resend_offers SET lease_expires_at = now() - interval '1 second'");
    expect(await answerResendRepository.failStaleNotices()).toHaveLength(1);
    expect(await answerResendRepository.claimNotices(10)).toEqual([]);
    expect(await status(token)).toMatchObject({ diagnostic_code: "AGENT_TELEGRAM_RESEND_NOTICE_FAILED", status: "notice_failed" });
  });

  it("decides a press once, so the queue's replay of the same press sends nothing", async () => {
    const { token } = await offered();
    const press = { messageId: "500", telegramChatId: CHAT, token, updateId: "9001" };
    const claimed = await answerResendRepository.claimResend(press);
    expect(claimed).toMatchObject({ offer: { attempts: 1, deliveryInput: { message: "Ответ" } }, status: "claimed" });
    expect(await answerResendRepository.claimResend(press)).toEqual({ status: "decided" });
  });

  it("lets a second press wait while the first sends, then refuses a resent offer", async () => {
    const { token } = await offered();
    const first = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "1" });
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "2" }))
      .toEqual({ status: "in_progress" });
    if (first.status !== "claimed") throw new Error("expected a claim");
    expect(await answerResendRepository.finishResend(first.offer.id, first.offer.leaseToken, { status: "resent" })).toBe(true);
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "3" }))
      .toEqual({ status: "resent" });
  });

  // The arrival answered "already sending" to a second tap; minutes later the chat queue reaches the
  // same tap after the first resend ended unclear. Acting on it then would be a resend nobody asked for.
  it("never acts on a press that was already answered, when the queue reaches it later", async () => {
    const { token } = await offered();
    const first = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "1" });
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "2" }))
      .toEqual({ status: "in_progress" });
    if (first.status !== "claimed") throw new Error("expected a claim");
    await answerResendRepository.finishResend(first.offer.id, first.offer.leaseToken,
      { diagnosticCode: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", status: "offered" });

    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "2" }))
      .toEqual({ status: "decided" });
    expect(await status(token)).toMatchObject({ attempts: 1, status: "offered" });
  });

  it("records a press that names no offer once", async () => {
    expect(await answerResendRepository.recordPress("77", "rs:short")).toBe(true);
    expect(await answerResendRepository.recordPress("77", "rs:short")).toBe(false);
  });

  it("keeps a running resend's lease alive, and drops the answer once the offer is done", async () => {
    const { token } = await offered();
    const claim = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "1" });
    if (claim.status !== "claimed") throw new Error("expected a claim");
    await database().query("UPDATE telegram_answer_resend_offers SET lease_expires_at = now() + interval '1 second'");
    expect(await answerResendRepository.renewResend(claim.offer.id, claim.offer.leaseToken)).toBe(true);
    const lease = await database().query("SELECT lease_expires_at > now() + interval '50 seconds' AS renewed FROM telegram_answer_resend_offers");
    expect(lease.rows[0]).toEqual({ renewed: true });

    await answerResendRepository.finishResend(claim.offer.id, claim.offer.leaseToken, { status: "resent" });
    expect(await status(token)).toMatchObject({ delivery_input: "null", status: "resent" });
    expect(await answerResendRepository.renewResend(claim.offer.id, claim.offer.leaseToken)).toBe(false);
  });

  it("gives the offer back after an unclear resend, and takes it from a process that died", async () => {
    const { token } = await offered();
    const first = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "1" });
    if (first.status !== "claimed") throw new Error("expected a claim");
    await answerResendRepository.finishResend(first.offer.id, first.offer.leaseToken,
      { diagnosticCode: "AGENT_TELEGRAM_FINAL_DELIVERY_AMBIGUOUS", status: "offered" });
    const second = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "2" });
    expect(second).toMatchObject({ offer: { attempts: 2 }, status: "claimed" });
    await database().query("UPDATE telegram_answer_resend_offers SET lease_expires_at = now() - interval '1 second'");
    const third = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "3" });
    expect(third).toMatchObject({ offer: { attempts: 3 }, status: "claimed" });
    if (second.status !== "claimed") throw new Error("expected a claim");
    // The dead process's late outcome cannot overwrite the press that took over.
    expect(await answerResendRepository.finishResend(second.offer.id, second.offer.leaseToken, { status: "resent" })).toBe(false);
  });

  // The press's process died after Telegram confirmed the answer, or its "resent" was never stored:
  // the attempt's own barrier says delivered, so the next press must not send the answer again.
  it("finds a dead press's answer delivered instead of sending it again", async () => {
    const { deliveryId, token } = await offered();
    const claim = await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "41" });
    if (claim.status !== "claimed") throw new Error("expected a claim");
    await database().query(
      `INSERT INTO telegram_final_deliveries
         (agent_session_id, agent_turn_id, output_hash, expected_chunk_count, status, started_at, completed_at)
       SELECT agent_session_id, agent_turn_id || '/resend/41', $2, 1, 'delivered', now(), now()
         FROM telegram_final_deliveries WHERE id = $1`,
      [deliveryId, "c".repeat(64)],
    );
    await database().query("UPDATE telegram_answer_resend_offers SET lease_expires_at = now() - interval '1 second'");

    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "42" }))
      .toEqual({ status: "resent" });
    expect(await status(token)).toMatchObject({ delivery_input: "null", status: "resent" });
  });

  it("takes over a dead press whose answer never reached Telegram", async () => {
    const { token } = await offered();
    await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "51" });
    await database().query("UPDATE telegram_answer_resend_offers SET lease_expires_at = now() - interval '1 second'");

    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "52" }))
      .toMatchObject({ offer: { attempts: 2 }, status: "claimed" });
  });

  it("sends no notice for an offer that expired before its turn came", async () => {
    await offer();
    await database().query("UPDATE telegram_answer_resend_offers SET expires_at = now() - interval '1 minute'");
    expect(await answerResendRepository.claimNotices(10)).toEqual([]);
  });

  it("honours a press under a notice that arrived although its send looked broken", async () => {
    const { token } = await offer();
    const [notice] = await answerResendRepository.claimNotices(10);
    await answerResendRepository.markNoticeFailed(notice!.id, notice!.leaseToken, "AGENT_TELEGRAM_RESEND_NOTICE_FAILED");
    const claimed = await answerResendRepository.claimResend({ messageId: "777", telegramChatId: CHAT, token, updateId: "1" });
    expect(claimed).toMatchObject({ offer: { noticeMessageId: "777" }, status: "claimed" });
  });

  it("refuses a press from another chat, under another message, or before the notice is recorded", async () => {
    const pending = await offer();
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token: pending.token, updateId: "1" }))
      .toEqual({ status: "not_ready" });
    await answerResendRepository.markOffered((await answerResendRepository.claimNotices(10))[0]!.id,
      (await database().query("SELECT lease_token::text FROM telegram_answer_resend_offers")).rows[0].lease_token, "500");
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: "42", token: pending.token, updateId: "2" }))
      .toEqual({ status: "unknown" });
    expect(await answerResendRepository.claimResend({ messageId: "501", telegramChatId: CHAT, token: pending.token, updateId: "3" }))
      .toEqual({ status: "unknown" });
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token: newAnswerResendToken(), updateId: "4" }))
      .toEqual({ status: "unknown" });
  });

  it("expires a press after a day and erases the offer a day later", async () => {
    const { token } = await offered();
    await database().query("UPDATE telegram_answer_resend_offers SET expires_at = now() - interval '1 hour'");
    expect(await answerResendRepository.claimResend({ messageId: "500", telegramChatId: CHAT, token, updateId: "1" }))
      .toEqual({ status: "expired" });
    expect(await status(token)).toMatchObject({ delivery_input: "null", status: "expired" });
    expect(await answerResendRepository.purgeExpired()).toBe(0);
    await database().query("UPDATE telegram_answer_resend_offers SET expires_at = now() - interval '25 hours'");
    expect(await answerResendRepository.purgeExpired()).toBe(1);
  });
});
