/**
 * What one look of a check leads to (#638).
 *
 * Constructs covered:
 * - Nothing new goes on in silence; a find wakes the agent and leaves the position as it was until the run has ended.
 * - A broken script wakes on the third failure in a row, lost access at once, a silent service after a day; each only once
 *   until a look works again.
 * - Properties: a failed look never moves the position or the quiet count, one trouble wakes at most once, and the next
 *   look is always ahead and never sooner than the asked interval.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { ScheduleCheckResult } from "./schedule-check-contract.js";
import { decideScheduleCheck, retryDelayMinutes, type ScheduleCheckState } from "./schedule-check-decision.js";

const NOW = new Date("2026-12-24T10:00:00Z");
const FRESH: ScheduleCheckState = { everyMinutes: 5, position: { seen: ["a"] }, quietChecks: 3, trouble: null };
const BROKEN: ScheduleCheckResult = { detail: "exit code 6: curl", errorCode: "AGENT_SCHEDULE_CHECK_FAILED", kind: "broken" };
const LOST: ScheduleCheckResult = { errorCode: "AGENT_MAIL_ACCESS_LOST", kind: "access_lost" };
const DOWN: ScheduleCheckResult = { errorCode: "AGENT_MAIL_UNAVAILABLE", kind: "unavailable" };

const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);

/** Looks one after another, each at the time the previous one named; the wakes with their hour. */
function run(looks: readonly ScheduleCheckResult[]) {
  let state: ScheduleCheckState = FRESH;
  let at = NOW;
  const wakes: { hour: number; trigger: string }[] = [];
  for (const look of looks) {
    const decision = decideScheduleCheck(state, look, at);
    if (decision.wake !== null) wakes.push({ hour: (at.getTime() - NOW.getTime()) / 3_600_000, trigger: decision.wake.trigger });
    state = { ...decision.state, everyMinutes: state.everyMinutes };
    at = decision.nextCheckAt;
  }
  return { state, wakes };
}

describe("one look of a schedule's check", () => {
  it("goes on in silence when there is nothing new", () => {
    expect(decideScheduleCheck(FRESH, { kind: "quiet", position: { seen: [] } }, NOW)).toEqual({
      nextCheckAt: later(5), state: { position: { seen: [] }, quietChecks: 4, trouble: null }, wake: null,
    });
  });

  it("wakes the agent on a find and leaves what was seen as it was until the run has ended", () => {
    const decision = decideScheduleCheck(FRESH, { kind: "found", output: "письмо", position: { seen: ["a", "b"] } }, NOW);

    expect(decision.wake).toEqual({ output: "письмо", position: { seen: ["a", "b"] }, trigger: "fired" });
    expect(decision.state.position).toEqual({ seen: ["a"] });
  });

  it("wakes about a broken script on the third failure in a row and then keeps quiet", () => {
    expect(run(Array.from({ length: 40 }, () => BROKEN)).wakes).toEqual([{ hour: 10 / 60, trigger: "failed" }]);
    expect(run([BROKEN, BROKEN, { kind: "quiet", position: null }, BROKEN, BROKEN]).wakes).toEqual([]);
  });

  it("tells about lost access at once and once, and again only after it worked in between", () => {
    const lost = run([LOST, LOST, LOST, { kind: "quiet", position: null }, LOST]);

    expect(lost.wakes.map((wake) => wake.trigger)).toEqual(["access_lost", "access_lost"]);
    expect(decideScheduleCheck(FRESH, LOST, NOW).nextCheckAt).toEqual(later(60));
  });

  it("waits a day for a service that does not answer, looking ever more rarely up to once an hour", () => {
    const down = run(Array.from({ length: 80 }, () => DOWN));

    expect(down.wakes).toHaveLength(1);
    expect(down.wakes[0]!.hour).toBeGreaterThanOrEqual(24);
    expect(down.wakes[0]!.hour).toBeLessThan(25.5);
  });

  it("keeps every promise for any sequence of looks", () => {
    const look = fc.oneof(
      fc.constant<ScheduleCheckResult>({ kind: "quiet", position: { seen: ["q"] } }),
      fc.constant<ScheduleCheckResult>({ kind: "found", output: "x", position: { seen: ["f"] } }),
      fc.constantFrom(BROKEN, LOST, DOWN),
    );
    fc.assert(fc.property(fc.array(look, { maxLength: 60 }), fc.integer({ max: 1_440, min: 5 }), (looks, everyMinutes) => {
      let state: ScheduleCheckState = { ...FRESH, everyMinutes };
      let at = NOW;
      let toldSinceItWorked = 0;
      for (const each of looks) {
        const decision = decideScheduleCheck(state, each, at);
        const worked = each.kind === "quiet" || each.kind === "found";
        if (!worked) {
          expect(decision.state.position).toEqual(state.position);
          expect(decision.state.quietChecks).toBe(state.quietChecks);
          toldSinceItWorked += decision.wake === null ? 0 : 1;
          expect(toldSinceItWorked).toBeLessThanOrEqual(1);
        } else toldSinceItWorked = 0;
        expect(decision.nextCheckAt.getTime() - at.getTime()).toBeGreaterThanOrEqual(everyMinutes * 60_000);
        state = { ...decision.state, everyMinutes };
        at = decision.nextCheckAt;
      }
    }));
  });

  it("puts a failed run off for longer each time, up to an hour, and never sooner than asked", () => {
    expect([0, 1, 2, 3, 4, 50].map((retries) => retryDelayMinutes(5, retries))).toEqual([5, 10, 20, 40, 60, 60]);
    expect(retryDelayMinutes(1_440, 5)).toBe(1_440);
  });
});
