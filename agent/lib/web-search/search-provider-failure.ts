/**
 * A provider's failure together with how long it is worth leaving that provider alone.
 *
 * Export:
 * - `SearchProviderFailure`: `errorName` and `causeCode` name the original error for the log, never its text,
 *   which may quote the answer; `failure` is what the model may see, `pauseMs` of 0 means that only this
 *   query was refused, `status` is the HTTP status when there was an answer.
 */
import type { ModelFacingError } from "../model-facing-error.js";

export class SearchProviderFailure extends Error {
  readonly causeCode?: string;
  readonly errorName?: string;

  constructor(readonly failure: ModelFacingError, readonly pauseMs: number, readonly status?: number) {
    super(failure.message, { cause: failure });
    this.name = "SearchProviderFailure";
    const original = failure.cause;
    if (original instanceof Error) {
      this.errorName = original.name;
      // undici hides the network reason (ECONNRESET and the like) one level deeper.
      const code = (original.cause as { code?: unknown } | undefined)?.code;
      if (typeof code === "string") this.causeCode = code;
    }
  }
}
