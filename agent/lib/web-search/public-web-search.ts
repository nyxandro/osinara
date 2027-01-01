/**
 * The bot's web search: Keenable first, Exa in reserve (the owner's decision, 31.12.2026).
 *
 * Export:
 * - `createPublicWebSearch`: a search that remembers in memory when Keenable is worth asking again.
 *
 * Key constructs:
 * - One query makes at most one attempt per provider. A pause only changes who is asked first: while it
 *   lasts Exa answers, and Keenable is still asked when Exa refuses.
 * - A restart forgets the pause, and the next query simply finds out again.
 * - Each query writes one line: who answered and why the other did not. The query itself is never logged.
 */
import type { ModelFacingError } from "../model-facing-error.js";
import { SearchProviderFailure } from "./search-provider-failure.js";
import type { WebSearchQuery } from "./search-request.js";

const SEARCH_MAX_CONTEXT_CHARACTERS = 50_000;

type SearchProvider = (input: WebSearchQuery) => Promise<string>;
type ProviderName = "exa" | "keenable";

export interface SearchRefusal {
  readonly causeCode?: string;
  readonly errorCode: string;
  readonly errorName?: string;
  readonly pauseSeconds?: number;
  readonly provider: ProviderName;
  readonly status?: number;
}

export interface SearchRecord {
  readonly answeredBy: ProviderName | null;
  readonly code: "AGENT_WEB_SEARCH_METRICS";
  readonly durationMs: number;
  readonly refusals: readonly SearchRefusal[];
}

export function createPublicWebSearch(dependencies: {
  readonly exa: SearchProvider;
  readonly keenable: SearchProvider;
  readonly log: (record: SearchRecord) => void;
  readonly now: () => number;
}): (input: WebSearchQuery) => Promise<{ content: string; truncated: boolean }> {
  const { log, now } = dependencies;
  let keenablePausedUntil = 0;

  return async (input) => {
    const startedAt = now();
    const order: readonly ProviderName[] = startedAt < keenablePausedUntil ? ["exa", "keenable"] : ["keenable", "exa"];
    const refusals: SearchRefusal[] = [];
    const record = (answeredBy: ProviderName | null) =>
      log({ answeredBy, code: "AGENT_WEB_SEARCH_METRICS", durationMs: now() - startedAt, refusals });
    let lastFailure: ModelFacingError | undefined;

    for (const provider of order) {
      try {
        const text = await dependencies[provider](input);
        record(provider);
        return { content: text.slice(0, SEARCH_MAX_CONTEXT_CHARACTERS), truncated: text.length > SEARCH_MAX_CONTEXT_CHARACTERS };
      } catch (error) {
        if (!(error instanceof SearchProviderFailure)) throw error;
        const { causeCode, errorName, failure, pauseMs, status } = error;
        // Parallel searches may fail differently: the longest pause holds.
        if (provider === "keenable") keenablePausedUntil = Math.max(keenablePausedUntil, now() + pauseMs);
        lastFailure = failure;
        refusals.push({
          errorCode: failure.code, provider,
          ...(provider === "keenable" ? { pauseSeconds: Math.round(pauseMs / 1_000) } : {}),
          ...(status === undefined ? {} : { status }),
          ...(errorName === undefined ? {} : { errorName }),
          ...(causeCode === undefined ? {} : { causeCode }),
        });
      }
    }
    record(null);
    throw lastFailure;
  };
}
