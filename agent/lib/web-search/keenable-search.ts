/**
 * Keenable, the first search provider: keyless access, limited per IP address by the hour and the month.
 *
 * Export:
 * - `searchKeenable`: the results as text for the model, or `SearchProviderFailure`.
 *
 * Key constructs:
 * - Every refusal for a limit names in `Retry-After` when the limit ends; that time is the pause. A 429
 *   without it concerns this one query (a site that needs a key), and so does any other 4xx.
 * - An outage, silence or an unreadable answer pauses the provider for five minutes.
 * - Cards are off: they are Keenable's own summaries, and the model would cite them as a site.
 * - Keenable stores the queries it receives (accepted by the owner on 31.12.2026).
 */
import { z } from "zod";

import { SearchProviderFailure } from "./search-provider-failure.js";
import { readSearchBody, type WebSearchQuery } from "./search-request.js";
import { normalizeSearchFailure, searchError } from "./web-search-errors.js";

const KEENABLE_ENDPOINT = "https://api.keenable.ai/v1/search/public";
// The longest answer measured was about 4 seconds; Exa still has to fit after it.
const KEENABLE_TIMEOUT_MS = 8_000;
// Five results then come to about the 15,000 characters that Exa returns.
const SNIPPET_MAX_CHARACTERS = 3_000;
const OUTAGE_PAUSE_MS = 5 * 60 * 1_000;
const LIMIT_PAUSE_MAX_MS = 24 * 60 * 60 * 1_000;

const answerSchema = z.object({
  results: z.array(z.object({
    published_at: z.string().nullish(),
    snippet: z.string().nullish(),
    title: z.string().nullish(),
    url: z.string().min(1),
  })),
});

function refusalPauseMs(response: Response): number {
  if (response.status >= 500) return OUTAGE_PAUSE_MS;
  const retryAfter = response.headers.get("retry-after");
  if (response.status !== 429 || retryAfter === null) return 0;
  const seconds = Number(retryAfter);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1_000, LIMIT_PAUSE_MAX_MS) : OUTAGE_PAUSE_MS;
}

export async function searchKeenable(input: WebSearchQuery, fetchImplementation: typeof fetch): Promise<string> {
  let status: number | undefined;
  try {
    const response = await fetchImplementation(KEENABLE_ENDPOINT, {
      method: "POST",
      headers: { "content-type": "application/json", "x-keenable-title": "Osinara" },
      body: JSON.stringify({
        disable_cards: true, max_results: input.numResults, query: input.query, snippet_max_length: SNIPPET_MAX_CHARACTERS,
      }),
      signal: AbortSignal.timeout(KEENABLE_TIMEOUT_MS),
      redirect: "error",
    });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw new SearchProviderFailure(
        searchError(status === 429 ? "AGENT_WEB_SEARCH_RATE_LIMITED" : "AGENT_WEB_SEARCH_FAILED"), refusalPauseMs(response), status,
      );
    }
    const answer = answerSchema.safeParse(JSON.parse(await readSearchBody(response)));
    if (!answer.success) throw searchError("AGENT_WEB_SEARCH_RESPONSE_INVALID", answer.error);
    if (answer.data.results.length === 0) return "No results were found for this query.";
    return answer.data.results.map((result) => [
      `Title: ${result.title || "N/A"}`, `URL: ${result.url}`, `Published: ${result.published_at || "N/A"}`, result.snippet ?? "",
    ].join("\n")).join("\n\n---\n\n");
  } catch (error) {
    if (error instanceof SearchProviderFailure) throw error;
    throw new SearchProviderFailure(normalizeSearchFailure(error), OUTAGE_PAUSE_MS, status);
  }
}
