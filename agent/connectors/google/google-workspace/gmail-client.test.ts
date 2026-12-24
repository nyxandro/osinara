/**
 * Direct Gmail API client of the mail check (#638).
 *
 * Constructs covered:
 * - A search carries the token and the query, reads every page and stops at its bound, saying that there is more.
 * - Google's answers are sorted into lost access, a temporary failure and a refused request; the token and the search never
 *   reach an error.
 * - A letter's envelope is one line per field; a letter gone since the search is null.
 */
import { describe, expect, it, vi } from "vitest";

import { createGmailClient, GmailCallError } from "./gmail-client.js";

const TOKEN = "ya29.secret-access-token";

function reply(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), { headers: { "content-type": "application/json" }, status });
}
const googleError = (status: number, reason: string) => reply(status, { error: { code: status, errors: [{ reason }], message: reason } });

function clientWith(...responses: Array<Error | Response>) {
  const fetchMock = vi.fn<typeof fetch>();
  for (const response of responses) {
    if (response instanceof Error) fetchMock.mockRejectedValueOnce(response);
    else fetchMock.mockResolvedValueOnce(response);
  }
  return { client: createGmailClient(TOKEN, new AbortController().signal, fetchMock), fetchMock };
}
const params = (call: Parameters<typeof fetch>) => new URL(String(call[0])).searchParams;

describe("gmail client", () => {
  it("reads every page of a search, an empty one in the middle included", async () => {
    const { client, fetchMock } = clientWith(
      reply(200, { messages: [{ id: "a", threadId: "t" }], nextPageToken: "p2" }),
      reply(200, { nextPageToken: "p3" }),
      reply(200, { messages: [{ id: "b" }, { id: "a" }] }),
    );
    await expect(client.search("(from:a.example) after:100", 500)).resolves.toEqual({ ids: ["a", "b"], more: false });
    expect(params(fetchMock.mock.calls[0]!).get("q")).toBe("(from:a.example) after:100");
    expect(fetchMock.mock.calls.map((call) => params(call).get("pageToken"))).toEqual([null, "p2", "p3"]);
    expect(fetchMock.mock.calls[0]![1]?.headers).toEqual({ authorization: `Bearer ${TOKEN}` });
  });

  it("stops at the bound and says that there is more", async () => {
    const { client, fetchMock } = clientWith(reply(200, { messages: [{ id: "a" }, { id: "b" }], nextPageToken: "p2" }));
    await expect(client.search("x", 2)).resolves.toEqual({ ids: ["a", "b"], more: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("answers a mailbox without matches with an empty list", async () => {
    await expect(clientWith(reply(200, { resultSizeEstimate: 0 })).client.search("x", 5)).resolves.toEqual({ ids: [], more: false });
  });

  it.each([
    [googleError(401, "authError"), "auth"],
    [googleError(403, "domainPolicy"), "auth"],
    [googleError(403, "insufficientPermissions"), "auth"],
    [googleError(403, "userRateLimitExceeded"), "transient"],
    [googleError(403, "accessNotConfigured"), "transient"],
    [googleError(429, "rateLimitExceeded"), "transient"],
    [googleError(503, "backendError"), "transient"],
    [new Response("<html>Bad gateway</html>", { status: 502 }), "transient"],
    [new Response("<html>captive portal</html>", { status: 200 }), "transient"],
    [reply(200, { messages: "nothing like a list" }), "transient"],
    [googleError(400, "invalidArgument"), "rejected"],
    [googleError(400, "failedPrecondition"), "no_mailbox"],
    [new Response("<html>Forbidden by proxy</html>", { status: 403 }), "transient"],
  ])("sorts %#: %s", async (response, kind) => {
    const error = await clientWith(response as Response).client.search("x", 5).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GmailCallError);
    expect(error).toMatchObject({ kind });
  });

  it("treats a lost connection and a body cut off as temporary, without the token or the search", async () => {
    const cut = new Response(new ReadableStream({ start: (controller) => controller.error(new DOMException("timed out", "TimeoutError")) }), { status: 200 });
    for (const failure of [new TypeError(`fetch failed for ${TOKEN} secret-search`), cut]) {
      const error = await clientWith(failure).client.search("secret-search", 5).catch((caught: unknown) => caught);
      expect(error).toMatchObject({ kind: "transient" });
      expect(String(error)).not.toMatch(/ya29|secret-search/u);
    }
  });

  it("reads the envelope of a letter, and only that", async () => {
    const { client, fetchMock } = clientWith(reply(200, {
      id: "a", internalDate: "1798102800000", labelIds: ["INBOX", "UNREAD"],
      payload: { headers: [{ name: "from", value: "Магазин <help@shop.example>" }, { name: "Subject", value: "Заказ\r\n\u0000 4512" }] }, snippet: "Здравствуйте",
    }));
    await expect(client.letter("a")).resolves.toEqual({
      from: "Магазин <help@shop.example>", id: "a", labels: new Set(["INBOX", "UNREAD"]), receivedAt: new Date(1798102800000), subject: "Заказ 4512",
    });
    expect(params(fetchMock.mock.calls[0]!).get("format")).toBe("metadata");
    expect(params(fetchMock.mock.calls[0]!).getAll("metadataHeaders")).toEqual(["From", "Subject"]);
  });

  it("answers a letter gone since the search with null", async () => {
    await expect(clientWith(googleError(404, "notFound")).client.letter("a")).resolves.toBeNull();
  });
});
