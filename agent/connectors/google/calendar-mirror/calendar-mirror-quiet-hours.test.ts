/**
 * Quiet hours in the calendar mirror's delivery moment.
 *
 * Constructs covered:
 * - A moment outside quiet hours, or at their very end, stays as it is.
 */
import { describe, expect, it } from "vitest";

import { shiftForQuietHours } from "./calendar-mirror-quiet-hours.js";

describe("shiftForQuietHours", () => {
  it("leaves moments outside quiet hours alone", () => {
    expect(shiftForQuietHours("2027-02-05T12:00:00", { end: "08:00:00", start: "23:00:00" }))
      .toEqual({ crossedMidnight: false, local: "2027-02-05T12:00:00" });
    expect(shiftForQuietHours("2027-02-05T08:00:00", { end: "08:00:00", start: "23:00:00" }))
      .toEqual({ crossedMidnight: false, local: "2027-02-05T08:00:00" });
  });
});
