/**
 * A scenario's answer whose Telegram send broke in the network, on real PostgreSQL (#589).
 *
 * Constructs covered:
 * - The break turns the delivery ambiguous and keeps the answer for a resend, in one transaction.
 * - The run is done: completed and counted, a one-time scenario closes, the owner gets no notice,
 *   and the channel's later failure of the run finds nothing to fail.
 * - A crash that cut the send leaves one offer, however often the turn is replayed.
 */
import { createHash } from "node:crypto";

import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { agentScheduleDispatchRepository as dispatch } from "../agent-schedules/agent-schedule-dispatch-repository.js";
import { admitScheduledAgentTurn } from "../agent-schedules/agent-schedule-recovery.js";
import { agentScheduleRepository as schedules } from "../agent-schedules/agent-schedule-repository.js";
import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { deliverTelegramFinalOutput, TelegramFinalDeliveryOffered } from "../telegram-final-delivery.js";
import { telegramFinalDeliveryRepository } from "../telegram-final-delivery-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Нужна отдельная БД *_test");
}

const OFFER = { deliveryInput: { message: "Чейнжлог" }, formatVersion: 1, messageThreadId: null, telegramChatId: "123" };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// The barrier's identity of this one-message answer, as `deliverTelegramFinalOutput` computes it.
const OUTPUT_HASH = hash({ chunks: [hash("Чейнжлог")], deliveryIdentity: { chatId: "123" } });

function reset(): TypeError {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) });
}

(enabled ? describe : describe.skip)("scenario answer kept for a resend", () => {
  beforeEach(async () => { await database().query("TRUNCATE families, users, telegram_final_deliveries CASCADE"); });
  afterAll(closeDatabase);

  async function setup(recurrence: "once" | "minutely" = "minutely") {
    const familyId = (await database().query("INSERT INTO families(name) VALUES ('Resend') RETURNING id")).rows[0].id;
    const userId = (await database().query("INSERT INTO users(telegram_user_id,display_name) VALUES ('123','Owner') RETURNING id")).rows[0].id;
    await database().query("INSERT INTO family_memberships(family_id,user_id,role) VALUES ($1,$2,'owner')", [familyId, userId]);
    const auth = { familyId, userId, role: "owner" as const, forumTopicId: null, groupId: null, groupType: null,
      messageThreadId: null, telegramChatId: "123", telegramChatType: "private" as const, telegramUserId: "123" };
    const schedule = await schedules.create(auth, { executionContext: "isolated", firstRunAt: new Date("2026-09-14T12:00:00Z"),
      operationKey: "create", recurrence: recurrence === "once" ? { kind: "once" } : { kind: "minutely", interval: 1 },
      maxRuns: null, scenarioPrompt: "Пришли чейнжлог", scope: "personal", timezone: "UTC", title: "Чейнжлог",
      userRequest: "Чейнжлог каждый день" });
    const [job] = await dispatch.claimDue({ now: new Date("2026-09-14T12:00:00Z"), limit: 1, leaseMilliseconds: 60_000 });
    const session = await sessionRepository.prepareTurn({ baseContinuationToken: `resend:${job!.runId}`,
      kind: "scheduled", telegramForumTopicId: null, familyId, groupId: null,
      now: new Date("2026-09-14T12:00:00Z"), scope: "personal", userId });
    await dispatch.markDispatchStarted(job!, { applicationSessionId: session.id });
    await admitScheduledAgentTurn({ runId: job!.runId, applicationSessionId: session.id, agentSessionId: job!.runId, agentTurnId: "turn_0" });
    return { auth, job: job!, schedule, sessionId: session.id };
  }

  function deliver(sessionId: string, agentSessionId: string, sendChunk = vi.fn().mockRejectedValue(reset())) {
    return deliverTelegramFinalOutput({ applicationSessionId: sessionId, deliveryIdentity: { chatId: "123" },
      agentSessionId, agentTurnId: "turn_0", answer: { files: null, markdown: "Чейнжлог", problems: [], source: null },
      replyButtons: false, resendOffer: OFFER, sendChunk });
  }

  async function offers() {
    return (await database().query(
      `SELECT offer.status, delivery.status AS delivery_status
         FROM telegram_answer_resend_offers offer JOIN telegram_final_deliveries delivery ON delivery.id = offer.delivery_id`,
    )).rows;
  }

  async function incidents(runId: string) {
    return Number((await database().query("SELECT count(*) FROM operational_incidents WHERE operation_key = $1",
      [`schedule-run:${runId}`])).rows[0].count);
  }

  it("keeps the broken answer and counts the run as done without a notice to the owner", async () => {
    const { auth, job, schedule, sessionId } = await setup();

    await expect(deliver(sessionId, job.runId)).rejects.toBeInstanceOf(TelegramFinalDeliveryOffered);
    expect(await offers()).toEqual([{ delivery_status: "ambiguous", status: "notice_pending" }]);

    expect(await dispatch.completeOfferedRun(sessionId, job.runId, new Date("2026-09-14T12:00:10Z"))).toBe(true);
    // The channel still closes the turn afterwards; it must find nothing left to fail.
    expect(await dispatch.failRun(sessionId, job.runId, "AGENT_SCHEDULE_DELIVERY_CONFIRMATION_MISSING", new Date())).toBe(false);

    const run = (await database().query("SELECT status::text, error_code FROM agent_schedule_runs WHERE id = $1", [job.runId])).rows[0];
    expect(run).toEqual({ error_code: null, status: "completed" });
    expect(await incidents(job.runId)).toBe(0);
    expect(await schedules.findById(auth, schedule.id)).toMatchObject({ completedRuns: 1, status: "active" });
  });

  it("closes a one-time scenario whose only answer is waiting for a resend", async () => {
    const { auth, job, schedule, sessionId } = await setup("once");

    await expect(deliver(sessionId, job.runId)).rejects.toBeInstanceOf(TelegramFinalDeliveryOffered);
    await dispatch.completeOfferedRun(sessionId, job.runId, new Date("2026-09-14T12:00:10Z"));

    expect(await schedules.findById(auth, schedule.id)).toMatchObject({ completedRuns: 1, status: "completed" });
    expect(await incidents(job.runId)).toBe(0);
  });

  it("leaves one offer for a send a crash cut, however often the turn is replayed", async () => {
    const { job, sessionId } = await setup();
    // The first attempt claimed the send and died before Telegram answered.
    const claimed = await telegramFinalDeliveryRepository.start({ applicationSessionId: sessionId, chunkCount: 1,
      agentSessionId: job.runId, agentTurnId: "turn_0", outputHash: OUTPUT_HASH });
    expect(claimed.status).toBe("started");

    const sendChunk = vi.fn();
    await expect(deliver(sessionId, job.runId, sendChunk)).rejects.toBeInstanceOf(TelegramFinalDeliveryOffered);
    await expect(deliver(sessionId, job.runId, sendChunk)).rejects.toBeInstanceOf(TelegramFinalDeliveryOffered);

    expect(sendChunk).not.toHaveBeenCalled();
    expect(await offers()).toEqual([{ delivery_status: "ambiguous", status: "notice_pending" }]);
  });
});
