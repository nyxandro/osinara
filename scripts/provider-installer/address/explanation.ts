/**
 * One ordinary obstacle on the way to a working address, said in words for the person.
 *
 * Exports:
 * - `Explanation`: stable code, what happened, what to do. Returned, not thrown, because "check again"
 *   without retyping is the usual answer to it.
 * - `explanationError`: the same obstacle as an `InstallerError`, for callers that have to stop.
 * - `formatUtcMoment`: a moment from someone else's clock, with its time zone named.
 */
import { InstallerError } from "../errors.js";

export interface Explanation {
  /** The technical reason, for the log only. */
  readonly cause?: unknown;
  readonly code: string;
  readonly hint: string;
  readonly message: string;
}

export function explanationError({ cause, code, hint, message }: Explanation): InstallerError {
  return new InstallerError(code, message, { cause, hint });
}

export function formatUtcMoment(moment: Date): string {
  const [date, time] = moment.toISOString().split("T") as [string, string];
  return `${date.split("-").reverse().join(".")} ${time.slice(0, 5)} по UTC`;
}
