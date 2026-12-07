import { describe, expect, it } from "vitest";

import { AppError } from "./app-error.js";
import { errorCauseFields, isTelegramTransportFailure } from "./error-cause.js";

function fetchFailed(cause: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

function coded(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

describe("errorCauseFields", () => {
  it("names the socket error that undici wraps under fetch failed", () => {
    expect(errorCauseFields(fetchFailed(coded("read ECONNRESET", "ECONNRESET")))).toEqual({
      causeCode: "ECONNRESET",
      causeMessage: "read ECONNRESET",
      causeName: "Error",
      errorMessage: "fetch failed",
      errorName: "TypeError",
    });
  });

  it("gives a timeout no cause code, as a DOMException carries only a numeric legacy code", () => {
    const fields = errorCauseFields(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
    expect(fields.errorName).toBe("TimeoutError");
    expect(fields).not.toHaveProperty("causeCode");
  });

  it("describes a value that is not an error by its type only", () => {
    expect(errorCauseFields("boom")).toEqual({ errorName: "string" });
  });
});

describe("isTelegramTransportFailure", () => {
  it("is a network failure when the connection reset after it was opened", () => {
    expect(isTelegramTransportFailure(fetchFailed(coded("read ECONNRESET", "ECONNRESET")))).toBe(true);
  });

  it("is a network failure when undici reports its own socket code", () => {
    expect(isTelegramTransportFailure(fetchFailed(coded("other side closed", "UND_ERR_SOCKET")))).toBe(true);
    expect(isTelegramTransportFailure(fetchFailed(coded("Connect Timeout Error", "UND_ERR_CONNECT_TIMEOUT")))).toBe(true);
  });

  it("is a network failure when fetch failed without a coded cause", () => {
    expect(isTelegramTransportFailure(fetchFailed(new Error("socket hang up")))).toBe(true);
  });

  it("recognises the rich-message path that prefixes fetch failed with its stable code", () => {
    const error = fetchFailed(coded("read ECONNRESET", "ECONNRESET"));
    Object.defineProperty(error, "message", {
      configurable: true,
      value: `AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_AMBIGUOUS: ${error.message}`,
      writable: true,
    });
    expect(isTelegramTransportFailure(error)).toBe(true);
  });

  it("is a network failure when the request timed out", () => {
    expect(isTelegramTransportFailure(new DOMException("timed out", "TimeoutError"))).toBe(true);
  });

  it("is not a network failure when the send was cancelled on purpose", () => {
    expect(isTelegramTransportFailure(new DOMException("aborted", "AbortError"))).toBe(false);
  });

  it("is not a network failure when Telegram answered with an HTTP status", () => {
    expect(isTelegramTransportFailure(new Error("Telegram sendMessage failed with HTTP 500."))).toBe(false);
    expect(isTelegramTransportFailure(new AppError(
      "AGENT_TELEGRAM_RICH_MESSAGE_DELIVERY_FAILED",
      "Telegram не принял оформленное сообщение",
      { details: { providerStatus: 502 } },
    ))).toBe(false);
  });

  it("is not a network failure when the code itself refused the message", () => {
    expect(isTelegramTransportFailure(new AppError(
      "AGENT_TELEGRAM_PLAIN_CHUNK_WITH_MEDIA",
      "Обычное сообщение не может нести файлы",
    ))).toBe(false);
    expect(isTelegramTransportFailure(new TypeError("Cannot read properties of undefined"))).toBe(false);
  });
});
