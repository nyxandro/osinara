/**
 * Keenable adapter tests.
 *
 * Constructs covered:
 * - The keyless request and the text the model reads.
 * - An honest empty answer, which is a result and not a failure.
 * - How long each kind of refusal keeps the provider aside.
 */
import { describe, expect, it, vi } from "vitest";

import { searchKeenable } from "./keenable-search.js";

const QUERY = { numResults: 5, query: "погода в Казани" };
const answer = (results: unknown) => async () => Response.json({ id: "srh_1", mode: "pro", query: "q", results });

describe("Keenable web search", () => {
  it("asks without a key and returns titles, links, dates and texts", async () => {
    const fetchMock = vi.fn(answer([
      { acquired_at: "2026-12-31T00:00:00Z", published_at: "2026-12-30T18:29:51Z", snippet: "Днём -5", title: "Погода", url: "https://example.ru/kazan" },
      { acquired_at: "2026-12-31T00:00:00Z", title: "Без текста", url: "https://example.ru/empty" },
    ]));
    const text = await searchKeenable(QUERY, fetchMock);

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.keenable.ai/v1/search/public");
    expect(new Headers(init.headers).get("x-keenable-title")).toBe("Osinara");
    expect(JSON.parse(init.body as string)).toEqual({
      disable_cards: true, max_results: 5, query: "погода в Казани", snippet_max_length: 3_000,
    });
    expect(text).toContain("Title: Погода\nURL: https://example.ru/kazan\nPublished: 2026-12-30T18:29:51Z\nДнём -5");
    expect(text).toContain("Title: Без текста\nURL: https://example.ru/empty");
  });

  it("reports an honest empty answer instead of failing", async () => {
    await expect(searchKeenable(QUERY, answer([]))).resolves.toBe("No results were found for this query.");
  });

  it.each([
    ["hourly limit", 429, { "retry-after": "1800" }, "AGENT_WEB_SEARCH_RATE_LIMITED", 1_800_000],
    ["monthly budget, no longer than a day", 429, { "retry-after": "2000000" }, "AGENT_WEB_SEARCH_RATE_LIMITED", 86_400_000],
    // The site named in this one query needs a key; other queries still pass.
    ["limit of one query", 429, {}, "AGENT_WEB_SEARCH_RATE_LIMITED", 0],
    ["rejected query", 400, {}, "AGENT_WEB_SEARCH_FAILED", 0],
    ["outage", 503, {}, "AGENT_WEB_SEARCH_FAILED", 300_000],
  ])("turns the %s into a pause", async (_name, status, headers, code, pauseMs) => {
    await expect(searchKeenable(QUERY, async () => new Response("{}", { headers: headers as Record<string, string>, status })))
      .rejects.toMatchObject({ failure: { code }, pauseMs, status });
  });

  it("names the network reason of an answer that broke off halfway", async () => {
    const reset = new TypeError("terminated", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) });
    const body = new ReadableStream({ pull: (controller) => controller.error(reset) });
    await expect(searchKeenable(QUERY, async () => new Response(body)))
      .rejects.toMatchObject({ causeCode: "ECONNRESET", errorName: "TypeError", pauseMs: 300_000, status: 200 });
  });

  it.each([
    ["silence", vi.fn().mockRejectedValue(new DOMException("late", "TimeoutError")), "AGENT_WEB_SEARCH_TIMEOUT"],
    ["broken connection", vi.fn().mockRejectedValue(new TypeError("fetch failed")), "AGENT_WEB_SEARCH_FAILED"],
    ["unreadable body", async () => new Response("<html>"), "AGENT_WEB_SEARCH_RESPONSE_INVALID"],
    ["unknown shape", async () => Response.json({ results: [{ title: "no url" }] }), "AGENT_WEB_SEARCH_RESPONSE_INVALID"],
  ])("sets the provider aside for five minutes after %s", async (_name, fetchMock, code) => {
    await expect(searchKeenable(QUERY, fetchMock as typeof fetch)).rejects.toMatchObject({ failure: { code }, pauseMs: 300_000 });
  });
});
