/**
 * What the owner learns of a failed run by schedule.
 *
 * Constructs covered:
 * - Each kind of failure names its own reason, and a second start is offered only when nothing was done.
 * - An answer that may have arrived outweighs the code: a second start would send it twice.
 * - Another member's personal scenario stays unnamed: only the owner gets these messages.
 */
import { describe, expect, it } from "vitest";

import { scheduleFailureSummary } from "./agent-schedule-failure-summary.js";

const FAILURE = {
  answerMayHaveArrived: false,
  errorCode: "AGENT_MODEL_TEMPORARILY_UNAVAILABLE",
  executionContext: "isolated" as const,
  nextRunAt: new Date("2026-12-23T07:00:00.000Z"),
  paused: false,
  timezone: "Europe/Moscow",
  title: "Утренний дайджест",
  toolCalled: false,
  updateWaiting: false,
};
const MAY_START_AGAIN = /можно запустить заново/u;

describe("scheduleFailureSummary", () => {
  it("offers a second start only when the run did nothing", () => {
    expect(scheduleFailureSummary(FAILURE)).toMatch(MAY_START_AGAIN);
    expect(scheduleFailureSummary({ ...FAILURE, toolCalled: true })).not.toMatch(MAY_START_AGAIN);
    expect(scheduleFailureSummary({ ...FAILURE, answerMayHaveArrived: true })).not.toMatch(MAY_START_AGAIN);
    expect(scheduleFailureSummary({ ...FAILURE, errorCode: "AGENT_TELEGRAM_FINAL_DELIVERY_FAILED" })).not.toMatch(MAY_START_AGAIN);
  });

  it("gives every kind of failure its own reason", () => {
    const reasons = [
      {}, { updateWaiting: true }, { errorCode: "AGENT_MODEL_CALL_FAILED" }, { errorCode: "AGENT_TELEGRAM_FINAL_DELIVERY_FAILED" },
      { answerMayHaveArrived: true }, { errorCode: "AGENT_TURN_MODEL_STEP_LIMIT_EXCEEDED" }, { errorCode: "AGENT_TURN_FAILED" },
    ].map((change) => scheduleFailureSummary({ ...FAILURE, ...change }));
    expect(new Set(reasons).size).toBe(reasons.length);
    expect(scheduleFailureSummary({ ...FAILURE, errorCode: "AGENT_MODEL_FIRST_CHUNK_TIMEOUT" })).toBe(reasons[0]);
  });

  it("does not name another member's personal scenario", () => {
    expect(scheduleFailureSummary(FAILURE)).toContain("Утренний дайджест");
    expect(scheduleFailureSummary({ ...FAILURE, title: null })).not.toContain("дайджест");
  });

  it("names the next run in the schedule's own clock, and none when there is none", () => {
    expect(scheduleFailureSummary(FAILURE)).toMatch(/23 .*10:00/u);
    for (const change of [{ nextRunAt: null }, { paused: true }]) {
      expect(scheduleFailureSummary({ ...FAILURE, ...change })).not.toContain("10:00");
    }
  });
});
