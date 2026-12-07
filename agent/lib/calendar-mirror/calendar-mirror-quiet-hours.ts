/**
 * When a reminder really goes out under quiet hours, for the calendar mirror.
 *
 * Export:
 * - `shiftForQuietHours`: the local moment a reminder really goes out, as the dispatcher delays it.
 */
import { addLocalDays } from "../../connectors/host/time.js";
import type { QuietHours } from "./calendar-mirror-contract.js";

/**
 * Delivery moment under quiet hours, mirroring `reminder-dispatch-repository.ts`: inside the window
 * the message waits for its end, on the next day when a window crossing midnight began that evening.
 */
export function shiftForQuietHours(local: string, quiet: QuietHours | null): { crossedMidnight: boolean; local: string } {
  if (quiet === null) return { crossedMidnight: false, local };
  const time = local.slice(11);
  const date = local.slice(0, 10);
  const atEnd = `${date}T${quiet.end}`;
  if (quiet.start < quiet.end) {
    return time >= quiet.start && time < quiet.end
      ? { crossedMidnight: false, local: atEnd }
      : { crossedMidnight: false, local };
  }
  if (time >= quiet.start) return { crossedMidnight: true, local: addLocalDays(atEnd, 1) };
  if (time < quiet.end) return { crossedMidnight: false, local: atEnd };
  return { crossedMidnight: false, local };
}
