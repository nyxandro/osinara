/**
 * Real clock tests.
 *
 * Constructs covered:
 * - `sleepFor`, `monotonicClock`: the promises the download waits rely on.
 */
import { describe, expect, it } from "vitest";

import { monotonicClock, sleepFor } from "./timing.js";

describe("sleepFor", () => {
  it("wakes up after the given time by the monotonic clock", async () => {
    const startedAt = monotonicClock();
    await sleepFor(20);

    expect(monotonicClock() - startedAt).toBeGreaterThanOrEqual(19);
  });

  it("does not hold up anyone after an abort, before or during the sleep", async () => {
    const controller = new AbortController();
    const sleeping = sleepFor(600_000, controller.signal);
    controller.abort();

    await expect(sleeping).rejects.toThrow();
    await expect(sleepFor(600_000, controller.signal)).rejects.toThrow();
  });
});
