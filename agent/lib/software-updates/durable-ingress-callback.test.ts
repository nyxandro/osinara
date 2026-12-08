/**
 * Software update durable-ingress routing tests.
 *
 * Constructs covered:
 * - Application update callbacks are consumed before the dispatch start marker.
 * - Consumed callbacks complete their ingress item without creating a turn.
 */
import { NO_PRIVATE_QUESTIONS } from "../telegram-ingress.test-fixtures.js";
import { describe, expect, it, vi } from "vitest";

import type { TelegramIngressRepository } from "../telegram-ingress-contract.js";
import { createTelegramDurableIngress } from "../telegram-durable-ingress.js";

describe("software update callback durable ingress", () => {
  it("completes a handled callback without beginDispatch or dispatch", async () => {
    const claim = {
      attemptCount: 1,
      deliveryContinuationKey: "101::",
      ingressContinuationKey: "101::",
      leaseExpiresAt: new Date(Date.now() + 60_000),
      leaseToken: "123e4567-e89b-42d3-a456-426614174000",
      payload: {
        callback_query: {
          data: "su:a:callback-secret",
          from: { first_name: "Анна", id: 101, is_bot: false },
          id: "query-1",
          message: {
            chat: { id: 101, type: "private" },
            date: 1_700_000_000,
            message_id: 77,
            text: "Доступно обновление",
          },
        },
        update_id: 7001,
      },
      queueId: "123e4567-e89b-42d3-a456-426614174001",
      transcript: null,
      updateId: "7001",
      voice: null,
    };
    const repository = {
      acceptChatUpdate: vi.fn(),
      beginDispatch: vi.fn(),
      beginVoiceTranscription: vi.fn(),
      claimNext: vi.fn().mockResolvedValueOnce(claim).mockResolvedValueOnce(null),
      complete: vi.fn(),
      enqueue: vi.fn(),
      fail: vi.fn(),
      rekeyQueue: vi.fn(),
      release: vi.fn(),
      renewLease: vi.fn(),
      privateBurstReadyIn: vi.fn(async () => null),
      saveVoiceTranscript: vi.fn(),
    } satisfies TelegramIngressRepository;
    const handleSoftwareUpdateCallback = vi.fn().mockResolvedValue(true);
    const dispatch = vi.fn();
    let backgroundTask: Promise<unknown> | undefined;
    const ingress = createTelegramDurableIngress({
      reportFailure: vi.fn(),
      acceptChatUpdate: vi.fn(async () => true), answerCallbackQuietly: vi.fn(async () => undefined),
      authorizeVoice: vi.fn(),
      captureMessage: vi.fn(async () => ({ kind: "forwarded" as const })),
      botUsername: "osinara_bot",
      dispatch,
      dismissReplyButtons: vi.fn(async () => undefined),
      replyButtonsOnArrival: vi.fn(async () => undefined), answerResendOnArrival: vi.fn(async () => undefined), handleAnswerResendCallback: vi.fn(async () => false),
      handleReplyButtonPress: vi.fn(),
      handleSoftwareUpdateCallback,
      leaseMilliseconds: 60_000,

      privateQuestions: NO_PRIVATE_QUESTIONS,
      repository,
      runTurn: vi.fn(),
      transcribeVoice: vi.fn(),
    });

    await ingress.drain({
      waitUntil(task) {
        backgroundTask = task;
      },
    });
    await backgroundTask;

    expect(handleSoftwareUpdateCallback).toHaveBeenCalledWith(
      expect.objectContaining({ data: "su:a:callback-secret", id: "query-1" }),
    );
    expect(repository.complete).toHaveBeenCalledWith("7001", claim.leaseToken, undefined);
    expect(repository.beginDispatch).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
