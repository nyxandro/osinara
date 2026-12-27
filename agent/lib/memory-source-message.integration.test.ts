/**
 * The number of the group message a memory record came from (#640), on a real database.
 *
 * Constructs covered:
 * - A record read in its own group carries the timeline number of its message.
 * - In a private chat, in another group and after the message left the journal it carries none.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "./database.js";
import { createMainAgentMemoryFixture } from "./memory-agent-write.integration-fixtures.js";
import { memoryRepository } from "./memory-repository.js";
import { withSourceMessages } from "./memory-source-message.js";
import { toModelMemory } from "./model-memory.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL ?? "").pathname.endsWith("_test")) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
}

(enabled ? describe : describe.skip)("source message of a memory record", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE users, families CASCADE");
  });

  afterAll(closeDatabase);

  it("names the message only where it can be linked to", async () => {
    const fixture = await createMainAgentMemoryFixture();
    const stored = await memoryRepository.create(fixture.auth, {
      confirmation: "model_high",
      content: "Анна начала готовиться к марафону",
      explicitSource: {
        conversationId: fixture.conversationId, subject: { kind: "current_author" }, timelineEntryId: fixture.timelineEntryId,
      },
      kind: "episode",
      operationKey: "source-message",
      provenance: { sessionId: "agent-session-main", turnId: "agent-turn-main" },
      scope: "family",
      sensitivity: "normal",
      source: "turn:agent-session-main:agent-turn-main",
    });
    const record = toModelMemory(stored, null);
    const numbers = async (groupId: string | null) =>
      (await withSourceMessages({ groupId }, [record])).map((memory) => memory.sourceMessage);

    expect(await numbers(fixture.groupId)).toEqual(["#1"]);
    expect(await numbers(null)).toEqual([undefined]);
    expect(await numbers("00000000-0000-4000-8000-000000000001")).toEqual([undefined]);

    await database().query("DELETE FROM telegram_group_messages WHERE id = $1", [fixture.timelineEntryId]);
    expect(await numbers(fixture.groupId)).toEqual([undefined]);
  });
});
