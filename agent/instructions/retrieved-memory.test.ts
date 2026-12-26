/**
 * Retrieved memory on the clock of the chat.
 *
 * Constructs covered:
 * - The dates of the records and of the profile card are the chat's, not UTC; the words of a record stay.
 * - An unknown zone leaves the UTC mark, and a turn without memory asks for no zone.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const { chatTimezone, resolveMemoryBlock } = vi.hoisted(() => ({ chatTimezone: vi.fn(), resolveMemoryBlock: vi.fn() }));
vi.mock("../lib/chat-clock/chat-timezone.js", () => ({ chatTimezone }));
vi.mock("../lib/prompt/turn-blocks.js", () => ({ resolveMemoryBlock }));

import { retrievedMemoryInstructions } from "./retrieved-memory.js";

const RECORD = '[{"content":"сервер упал в 2026-12-26T21:14:27Z","observedAt":"2026-12-26T21:14:27.000Z"}]';
const context = { messages: [], session: { auth: { current: { attributes: {} }, initiator: null }, id: "s" }, turnId: "t" } as never;

beforeEach(() => {
  chatTimezone.mockReset().mockResolvedValue("Europe/Moscow");
  resolveMemoryBlock.mockReset().mockResolvedValue({ memory: RECORD, profileCard: RECORD });
});

describe("retrievedMemoryInstructions", () => {
  it("dates the records on the chat's clock", async () => {
    const local = '[{"content":"сервер упал в 2026-12-26T21:14:27Z","observedAt":"2026-12-27T00:14:27+03:00"}]';

    expect(await retrievedMemoryInstructions.resolve(context)).toEqual([{ content: local, role: "system" }, { content: local, role: "user" }]);
  });

  it("keeps the UTC mark while the zone is unknown", async () => {
    chatTimezone.mockResolvedValue(null);
    expect(await retrievedMemoryInstructions.resolve(context)).toEqual([{ content: RECORD, role: "system" }, { content: RECORD, role: "user" }]);
  });

  it("asks for no zone when there is nothing to show", async () => {
    resolveMemoryBlock.mockResolvedValue({ memory: null, profileCard: null });
    expect(await retrievedMemoryInstructions.resolve(context)).toEqual([]);
    expect(chatTimezone).not.toHaveBeenCalled();
  });
});
