/**
 * Telegram channel lifecycle of a wake-up turn.
 *
 * Constructs covered:
 * - A completed wake-up turn closes its run and does not spend the conversation's turn budget.
 * - A failed wake-up turn closes its run before the failure notice, which may itself fail.
 * - A cancelled wake-up turn closes its run with the cancellation code.
 * - An ordinary turn of the same conversation touches no wake-up run.
 * - A failure that ends the conversation asks for a new one with the failure's record; any other does not (#615).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({
  clearApprovals: vi.fn(),
  finishTurn: vi.fn(async () => true),
  hasPendingOperation: vi.fn(async () => false),
  recordTelegramFailure: vi.fn(),
  recordTurnCompleted: vi.fn(),
  recordTurnFailed: vi.fn(),
}));

vi.mock("../agent-schedules/scheduled-session.js", () => ({
  isScheduledSession: vi.fn(() => false),
  scheduledDeliveryMetadata: vi.fn(() => null),
}));
vi.mock("../sessions/session-context.js", () => ({
  applicationSessionId: vi.fn(() => "application-session-1"),
  registerTelegramDeliveredMessageRoutes: vi.fn(),
}));
vi.mock("../sessions/session-repository.js", () => ({
  sessionRepository: {
    hasPendingOperation: dependencies.hasPendingOperation,
    recordTurnCompleted: dependencies.recordTurnCompleted,
    recordTurnFailed: dependencies.recordTurnFailed,
    retireCancelledSession: vi.fn(),
  },
}));
vi.mock("../telegram-hitl/approval-repository.js", () => ({
  telegramHitlApprovalRepository: { clearForAgentSession: dependencies.clearApprovals },
}));
vi.mock("../memory-turn-source.js", () => ({
  bindMemoryTurnSources: vi.fn(),
  releaseMemoryTurnSources: vi.fn(),
  releaseResumedMemoryTurnSources: vi.fn(),
}));
vi.mock("../operational-incidents/telegram-failure.js", () => ({
  recordTelegramFailure: dependencies.recordTelegramFailure,
}));
vi.mock("./conversation-wakeup-run-repository.js", () => ({
  conversationWakeupRunRepository: { admitTurn: vi.fn(), finishTurn: dependencies.finishTurn },
}));

vi.mock("../reply-buttons/reply-button-delivery.js", () => ({ reportUndeliveredReplyButtons: vi.fn(), turnReplyButtons: vi.fn(() => null) }));
const { telegramTurnEvents } = await import("../../channels/telegram.js");

function context(attributes: Record<string, string>) {
  return {
    session: {
      auth: { current: { attributes, principalId: "user-1" } },
      id: "agent-session-1",
      turn: { id: "turn-4" },
    },
  };
}

const wakeupTurn = context({ conversationScheduleRunId: "run-1", telegramChatId: "101" });
const channel = { telegram: { chatId: "101" } };

function handler(event: "turn.cancelled" | "turn.completed" | "turn.failed") {
  return telegramTurnEvents[event] as (data: unknown, channel: unknown, ctx: unknown) => Promise<void>;
}

describe("telegram wake-up turn lifecycle", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dependencies.hasPendingOperation.mockResolvedValue(false);
    dependencies.finishTurn.mockResolvedValue(true);
    dependencies.recordTelegramFailure.mockResolvedValue(undefined);
  });

  it("closes the run of a completed wake-up without spending the turn budget", async () => {
    await handler("turn.completed")({}, channel, wakeupTurn);

    expect(dependencies.finishTurn).toHaveBeenCalledWith(expect.objectContaining({
      applicationSessionId: "application-session-1",
      agentSessionId: "agent-session-1",
      agentTurnId: "turn-4",
      end: { askedPerson: false, kind: "ended" },
      runId: "run-1",
    }));
    expect(dependencies.recordTurnCompleted).toHaveBeenCalledWith("application-session-1", "agent-session-1", false, false);
  });

  it("closes the run of a failed wake-up before its failure notice", async () => {
    dependencies.recordTelegramFailure.mockRejectedValue(new Error("incident store unavailable"));

    await expect(handler("turn.failed")({ code: "AGENT_MODEL_FAILED" }, channel, wakeupTurn)).rejects.toThrow("incident store");

    expect(dependencies.finishTurn).toHaveBeenCalledWith(expect.objectContaining({ end: { code: "AGENT_MODEL_FAILED", kind: "failed" }, runId: "run-1" }));
  });

  it("closes the run of a cancelled wake-up with the cancellation code", async () => {
    await handler("turn.cancelled")({}, channel, wakeupTurn);

    expect(dependencies.finishTurn).toHaveBeenCalledWith(expect.objectContaining({
      end: { kind: "withdrawn" },
      runId: "run-1",
    }));
  });

  // Production, 20 December 2026: every message of a chat failed with the same compaction error (#615).
  it("asks for a new conversation after a failure that ends it, and only then (#615)", async () => {
    const ordinaryTurn = context({ telegramChatId: "101" });

    await handler("turn.failed")({ code: "AGENT_COMPACTION_OUTPUT_TOO_LARGE" }, channel, ordinaryTurn);
    await handler("turn.failed")({ code: "AGENT_MODEL_FAILED" }, channel, ordinaryTurn);

    expect(dependencies.recordTurnFailed.mock.calls).toEqual([
      ["application-session-1", "agent-session-1", true],
      ["application-session-1", "agent-session-1", false],
    ]);
  });

  it("touches no wake-up run for an ordinary turn of the conversation", async () => {
    await handler("turn.completed")({}, channel, context({ telegramChatId: "101" }));

    expect(dependencies.finishTurn).not.toHaveBeenCalled();
    expect(dependencies.recordTurnCompleted).toHaveBeenCalledWith("application-session-1", "agent-session-1", false, true);
  });
});
