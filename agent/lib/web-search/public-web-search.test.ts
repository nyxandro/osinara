/**
 * Provider choice tests: Keenable first, Exa in reserve.
 *
 * Constructs covered:
 * - The same query goes to the other provider at once, one attempt each.
 * - A pause puts Exa first and ends by itself.
 * - Both failing stays an honest failure, and the record never holds the query.
 */
import { describe, expect, it, vi } from "vitest";

import { createPublicWebSearch } from "./public-web-search.js";
import { SearchProviderFailure } from "./search-provider-failure.js";
import { searchError } from "./web-search-errors.js";

const QUERY = { numResults: 5, query: "секретный запрос" };
const refusal = (pauseMs: number) => new SearchProviderFailure(searchError("AGENT_WEB_SEARCH_RATE_LIMITED"), pauseMs, 429);

function setup() {
  const calls: string[] = [];
  const clock = { now: 0 };
  const keenable = vi.fn(async () => { calls.push("keenable"); return "from keenable"; });
  const exa = vi.fn(async () => { calls.push("exa"); return "from exa"; });
  const log = vi.fn();
  const search = createPublicWebSearch({ exa, keenable, log, now: () => clock.now });
  const refuse = (pauseMs: number) => keenable.mockImplementationOnce(async () => { calls.push("keenable"); throw refusal(pauseMs); });
  return { calls, clock, exa, keenable, log, refuse, search };
}

describe("public web search", () => {
  it("asks Keenable and leaves Exa alone while Keenable answers", async () => {
    const { calls, search } = setup();
    await expect(search(QUERY)).resolves.toEqual({ content: "from keenable", truncated: false });
    expect(calls).toEqual(["keenable"]);
  });

  it("sends the refused query to Exa at once, then keeps to Exa until the pause ends", async () => {
    const { calls, clock, exa, refuse, search } = setup();
    refuse(60_000);
    await expect(search(QUERY)).resolves.toMatchObject({ content: "from exa" });
    expect(exa).toHaveBeenCalledWith(QUERY);
    clock.now = 59_999;
    await search(QUERY);
    clock.now = 60_000;
    await expect(search(QUERY)).resolves.toMatchObject({ content: "from keenable" });
    expect(calls).toEqual(["keenable", "exa", "exa", "keenable"]);
  });

  it("does not set Keenable aside for a refusal of one query", async () => {
    const { calls, refuse, search } = setup();
    refuse(0);
    await search(QUERY);
    await search(QUERY);
    expect(calls).toEqual(["keenable", "exa", "keenable"]);
  });

  it("still tries paused Keenable when Exa refuses", async () => {
    const { exa, keenable, refuse, search } = setup();
    refuse(300_000);
    await search(QUERY);
    exa.mockRejectedValueOnce(refusal(0));
    await expect(search(QUERY)).resolves.toMatchObject({ content: "from keenable" });
    expect(exa).toHaveBeenCalledTimes(2);
    expect(keenable).toHaveBeenCalledTimes(2);
  });

  it("keeps the longer pause when parallel searches fail differently", async () => {
    const { calls, clock, refuse, search } = setup();
    refuse(600_000);
    refuse(1_000);
    await Promise.all([search(QUERY), search(QUERY)]);
    clock.now = 2_000;
    calls.length = 0;
    await search(QUERY);
    expect(calls).toEqual(["exa"]);
  });

  it("fails honestly after one attempt each when both refuse", async () => {
    const { exa, keenable, refuse, search } = setup();
    refuse(1_000);
    exa.mockRejectedValueOnce(new SearchProviderFailure(searchError("AGENT_WEB_SEARCH_TIMEOUT"), 0));
    await expect(search(QUERY)).rejects.toMatchObject({ code: "AGENT_WEB_SEARCH_TIMEOUT" });
    expect(keenable).toHaveBeenCalledTimes(1);
    expect(exa).toHaveBeenCalledTimes(1);
  });

  it("records who answered and why the other did not, without the query", async () => {
    const { log, refuse, search } = setup();
    refuse(60_000);
    await search(QUERY);
    expect(log).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith({
      answeredBy: "exa", code: "AGENT_WEB_SEARCH_METRICS", durationMs: 0,
      refusals: [{ errorCode: "AGENT_WEB_SEARCH_RATE_LIMITED", pauseSeconds: 60, provider: "keenable", status: 429 }],
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(QUERY.query);
  });

  it("cuts an oversized answer and says so", async () => {
    const { keenable, search } = setup();
    keenable.mockResolvedValueOnce("x".repeat(50_001));
    const result = await search(QUERY);
    expect(result.truncated).toBe(true);
    expect(result.content).toHaveLength(50_000);
  });
});
