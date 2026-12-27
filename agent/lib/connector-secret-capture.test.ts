/**
 * Capture of a connector's secret before the message is queued (#596).
 *
 * Constructs covered:
 * - A private message matching a loaded connector's secret pattern goes to its `take` with the verified sender,
 *   is deleted from the chat and never goes on.
 * - A match of a connector that failed to load, or a `take` that throws, is deleted and never goes on either:
 *   the person is told to send it again later, and `AGENT_CONNECTOR_CAPTURE_FAILED` is logged without the secret.
 * - A message without a match, from a group, or from someone without an account goes on unchanged.
 * - Captures run in order and the first that takes the message wins, so an awaited API key is taken first.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { parseTelegramUpdate, type TelegramUpdate } from "../runtime/telegram/inbound.js";
import type { ConnectorCaller, ConnectorRuntime } from "../connectors/host/contract.js";
import { FIXTURE_DECLARATION } from "../connectors/test-support/fixture/connector.js";
import { createConnectorSecretCapture, type ConnectorSecretCaptureDependencies } from "./connector-secret-capture.js";
import { captureInOrder } from "./message-capture.js";

const SECRET = "fixture-secret-abcd1234";
const CALLER = { familyId: "family-1", presence: "live", role: "owner", userId: "user-1", zone: "private" } as ConnectorCaller;

function update(text: string, chat: { id: number; type: string } = { id: 101, type: "private" }): TelegramUpdate {
  const parsed = parseTelegramUpdate({
    message: { chat, date: 1, from: { first_name: "Анна", id: 101, is_bot: false }, message_id: 7, text },
    update_id: 1003,
  });
  if (parsed === null) throw new Error("TEST_UPDATE_INVALID");
  return parsed;
}

function capture(take: NonNullable<ConnectorRuntime["capture"]>["take"] | null, overrides: Partial<ConnectorSecretCaptureDependencies> = {}) {
  const deleteMessage = vi.fn(async () => undefined);
  const sendMessage = vi.fn(async () => undefined);
  const dependencies: ConnectorSecretCaptureDependencies = {
    callerFor: vi.fn(async () => CALLER),
    connectors: [{ declaration: FIXTURE_DECLARATION, runtime: take === null ? null : { capture: { take } } }],
    findIdentity: vi.fn(async () => ({ familyId: "family-1", role: "owner" as const, userId: "user-1" })),
    telegram: { deleteMessage, sendMessage },
    ...overrides,
  };
  const pending: Promise<unknown>[] = [];
  const run = createConnectorSecretCapture(dependencies);
  return {
    deleteMessage,
    dependencies,
    async handle(input: TelegramUpdate) {
      const outcome = await run(input, "1003", (work) => pending.push(work));
      await Promise.all(pending);
      return outcome;
    },
    sendMessage,
  };
}

function logged(spy: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
  return spy.mock.calls.map((call) => JSON.parse(String(call[0])) as Record<string, unknown>);
}

describe("connector secret capture", () => {
  afterEach(() => vi.restoreAllMocks());

  it("hands a matching message to the loaded connector with the verified sender", async () => {
    const take = vi.fn(async () => undefined);
    const { deleteMessage, handle, sendMessage } = capture(take);

    await expect(handle(update(`вот ключ ${SECRET}`))).resolves.toEqual({ kind: "consumed" });

    expect(take).toHaveBeenCalledWith({ chatId: "101", messageId: "7", text: `вот ключ ${SECRET}` }, CALLER);
    expect(deleteMessage).toHaveBeenCalledWith("101", "7");
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("withholds a match of a connector that failed to load and asks to send it later", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { deleteMessage, handle, sendMessage } = capture(null);

    await expect(handle(update(SECRET))).resolves.toEqual({ kind: "consumed" });

    expect(deleteMessage).toHaveBeenCalledWith("101", "7");
    expect(sendMessage).toHaveBeenCalledWith("101", expect.stringContaining(FIXTURE_DECLARATION.title), null);
    expect(sendMessage).toHaveBeenCalledWith("101", expect.stringContaining("AGENT_CONNECTOR_CAPTURE_FAILED"), null);
    expect(logged(errors)).toEqual([expect.objectContaining({ code: "AGENT_CONNECTOR_CAPTURE_FAILED", connector: "fixture" })]);
  });

  it("withholds the message when take throws and keeps the secret out of the log", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { handle, sendMessage } = capture(async () => { throw new Error(`portal refused ${SECRET}`); });

    await expect(handle(update(SECRET))).resolves.toEqual({ kind: "consumed" });

    expect(sendMessage).toHaveBeenCalledWith("101", expect.stringContaining("AGENT_CONNECTOR_CAPTURE_FAILED"), null);
    expect(logged(errors)).toEqual([expect.objectContaining({ code: "AGENT_CONNECTOR_CAPTURE_FAILED", connector: "fixture" })]);
    expect(JSON.stringify(logged(errors))).not.toContain(SECRET);
  });

  it("keeps no part of a secret that a long error message would cut in two", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    // The log keeps the first 200 characters of a message: this secret starts 15 characters before the cut.
    const refusal = `${"x".repeat(184)} ${SECRET}`;
    const { handle } = capture(async () => { throw new Error(refusal, { cause: new Error(refusal) }); });

    await handle(update(SECRET));

    expect(logged(errors)).toEqual([expect.objectContaining({ causeMessage: expect.any(String), errorMessage: expect.any(String) })]);
    expect(JSON.stringify(logged(errors))).not.toContain(SECRET.slice(0, 15));
  });

  it("says so when the message could not be deleted", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { deleteMessage, handle, sendMessage } = capture(vi.fn(async () => undefined));
    deleteMessage.mockRejectedValueOnce(new Error("too old"));

    await handle(update(SECRET));

    expect(sendMessage).toHaveBeenCalledWith("101", expect.stringContaining(FIXTURE_DECLARATION.title), null);
  });

  it("lets every other message go on", async () => {
    const take = vi.fn(async () => undefined);
    const { handle } = capture(take);
    const stranger = capture(take, { findIdentity: vi.fn(async () => null) });

    await expect(handle(update("обычное сообщение"))).resolves.toEqual({ kind: "forwarded" });
    await expect(handle(update(SECRET, { id: -100, type: "supergroup" }))).resolves.toEqual({ kind: "forwarded" });
    await expect(stranger.handle(update(SECRET))).resolves.toEqual({ kind: "forwarded" });
    expect(take).not.toHaveBeenCalled();
  });

  it("takes an awaited API key first", async () => {
    const take = vi.fn(async () => undefined);
    const apiKey = vi.fn(async () => ({ kind: "consumed" as const }));
    const connectors = createConnectorSecretCapture(capture(take).dependencies);

    await expect(captureInOrder([apiKey, connectors])(update(SECRET), "1003", () => undefined)).resolves.toEqual({ kind: "consumed" });
    expect(take).not.toHaveBeenCalled();
  });
});
