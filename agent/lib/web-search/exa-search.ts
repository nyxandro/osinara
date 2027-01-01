/**
 * Exa, the reserve search provider: its public MCP endpoint without a key, under an unpublished limit.
 *
 * Export:
 * - `searchExa`: the results as text for the model, or `SearchProviderFailure` without a pause: the reserve
 *   has nobody to give way to.
 */
import { SearchProviderFailure } from "./search-provider-failure.js";
import { readSearchBody, type WebSearchQuery } from "./search-request.js";
import { isExaQuotaNotice, normalizeSearchFailure, searchError } from "./web-search-errors.js";

const EXA_ENDPOINT = "https://mcp.exa.ai/mcp";
const EXA_TIMEOUT_MS = 30_000;

export async function searchExa(input: WebSearchQuery, fetchImplementation: typeof fetch): Promise<string> {
  const id = crypto.randomUUID();
  let status: number | undefined;
  try {
    const response = await fetchImplementation(EXA_ENDPOINT, {
      method: "POST",
      headers: { accept: "application/json, text/event-stream", "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: {
        name: "web_search_exa", arguments: { query: input.query, numResults: input.numResults },
      } }),
      signal: AbortSignal.timeout(EXA_TIMEOUT_MS),
      redirect: "error",
    });
    status = response.status;
    if (!response.ok) {
      await response.body?.cancel();
      throw searchError(response.status === 429 ? "AGENT_WEB_SEARCH_RATE_LIMITED" : "AGENT_WEB_SEARCH_FAILED");
    }
    const text = await readSearchBody(response);
    const payloads: unknown[] = response.headers.get("content-type")?.includes("text/event-stream")
      ? text.split(/\r?\n\r?\n/u).flatMap((event) => {
          const data = event.split(/\r?\n/u).filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trimStart()).join("\n");
          return data ? [JSON.parse(data)] : [];
        })
      : [JSON.parse(text)];
    const matches = payloads.filter((value): value is Record<string, any> =>
      value !== null && typeof value === "object" && "id" in value && value.id === id
    );
    if (matches.length !== 1 || matches[0]!.jsonrpc !== "2.0") throw searchError("AGENT_WEB_SEARCH_RESPONSE_INVALID");
    if (matches[0]!.error) throw searchError();
    const content = matches[0]!.result?.content;
    if (!Array.isArray(content) || content.some((item) => item?.type !== "text" || typeof item.text !== "string")) {
      throw searchError("AGENT_WEB_SEARCH_RESPONSE_INVALID");
    }
    if (content.some((item) => isExaQuotaNotice(item.text))) throw searchError("AGENT_WEB_SEARCH_RATE_LIMITED");
    if (matches[0]!.result?.isError) throw searchError();
    return content.map((item) => item.text as string).join("\n\n");
  } catch (error) {
    throw new SearchProviderFailure(normalizeSearchFailure(error), 0, status);
  }
}
