/**
 * Model-facing Telegram group history authorization tests.
 *
 * Constructs covered:
 * - `requireTelegramGroupHistoryAuthorization`: derives group identity only from verified auth.
 * - `searchTelegramGroupHistory`: forwards bounded filters without accepting a model scope.
 * - Group history shows attachment references of every kind: no grant decides what a group sees.
 * - Date filters fail fast even when this boundary is called without the model schema.
 * - The tool schema and every group mode teach exact, sequential history retrieval.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import listGroupHistory from "./tools/list_group_history.js";
import { AppError } from "./app-error.js";
import { modeInstructions } from "./prompt/mode-instructions.js";
import {
  requireTelegramGroupHistoryAuthorization,
  searchTelegramGroupHistory,
} from "./telegram-group-history.js";

function context(attributes: Record<string, unknown>) {
  return { session: { auth: { current: {
    attributes,
    authenticator: "telegram",
    principalId: "user-1",
    principalType: "user",
  } } } } as never;
}

describe("Telegram group history", () => {
  it("teaches exact filter and pagination semantics in the model-facing schema", () => {
    const description = listGroupHistory.description;
    const schema = z.toJSONSchema(
      listGroupHistory.inputSchema as unknown as z.ZodType,
    ) as {
      properties?: Record<string, { description?: string }>;
    };

    expect(description).toContain("not a semantic search");
    expect(description).toContain("combined with AND");
    expect(description).toContain("one call per model step");
    expect(description).toContain('{"beforeSequence":"320","limit":3}');
    expect(schema.properties?.query?.description).toContain("in any order");
    expect(schema.properties?.participant?.description).toContain("exact username");
    expect(schema.properties?.beforeSequence?.description).toContain("strictly less");
    expect(schema.properties?.sequenceFrom?.description).toContain("inclusive");
    expect(schema.properties?.sequenceTo?.description).toContain("inclusive");
    expect(schema.properties?.from?.description).toContain("inclusive");
    expect(schema.properties?.to?.description).toContain("inclusive");
    expect(schema.properties?.limit?.description).toContain("after all filters");
  });

  it.each([
    ["family", modeInstructions({ environment: "family" })],
    [
      "external with granted history",
      modeInstructions({
        capabilities: new Set(["list_group_history"]),
        environment: "external",
      }),
    ],
  ] as const)("forbids parallel history calls in the %s mode instructions", (_mode, instructions) => {
    expect(instructions).toContain("Do not call `list_group_history` several times in parallel");
    expect(instructions).toContain("wait for the result of the current call");
    expect(instructions).toContain("do not attribute a result to another set of filters");
  });

  it("uses the whole current verified family group without exposing a model scope", () => {
    expect(requireTelegramGroupHistoryAuthorization(context({
      groupId: "group-1",
      groupType: "family_private",
      telegramForumTopicId: "77",
    }))).toEqual({ familyId: null, groupId: "group-1", groupType: "family_private" });
  });

  it("fails closed outside a verified Telegram group", () => {
    expect(() => requireTelegramGroupHistoryAuthorization(context({
      telegramChatType: "private",
    }))).toThrowError(AppError);
    expect(() => requireTelegramGroupHistoryAuthorization(context({
      groupId: "group-1",
      groupType: "external",
    }))).toThrowError(AppError);
  });

  it("passes practical bounded filters to the repository", async () => {
    const repository = { search: vi.fn().mockResolvedValue({ entries: [], nextBeforeSequence: null, total: 0 }) };

    await searchTelegramGroupHistory(repository, { query: "ужин", limit: 20 }, context({
      familyId: "family-1",
      groupId: "group-1",
      groupType: "external",
    }));

    expect(repository.search).toHaveBeenCalledWith(expect.objectContaining({
      allTopics: true,
      groupId: "group-1",
      limit: 20,
      messageThreadId: null,
      query: "ужин",
    }));
  });

  it("keeps attachment metadata of every kind in an external group and in the family group", async () => {
    const baseEntry = {
      actorId: "user-1",
      actorKind: "user" as const,
      contentText: null,
      messageKind: "document",
      messageThreadId: null,
      replyToSequenceId: null,
      senderDisplayName: "Участник",
      senderUsername: "member",
      sentAt: "2026-08-09T10:00:00.000Z",
    };
    const repository = {
      search: vi.fn().mockResolvedValue({
        entries: [
          { ...baseEntry, attachment: { attachmentId: "attachment-text", fileName: "notes.md", kind: "document", mediaType: "text/markdown" }, sequenceId: "10" },
          { ...baseEntry, attachment: { attachmentId: "attachment-photo", fileName: "photo.jpg", kind: "photo", mediaType: "image/jpeg" }, messageKind: "photo", sequenceId: "11" },
          { ...baseEntry, attachment: { attachmentId: "attachment-zip", fileName: "archive.zip", kind: "document", mediaType: "application/zip" }, sequenceId: "12" },
        ],
        nextBeforeSequence: null,
      }),
    };

    for (const groupType of ["external", "family_private"] as const) {
      const result = await searchTelegramGroupHistory(
        repository,
        {},
        context({ familyId: "family-1", groupId: "group-1", groupType }),
      );

      expect((result as { entries: Array<{ attachment?: { attachmentId: string } }> }).entries.map((entry) => entry.attachment?.attachmentId), groupType)
        .toEqual(["attachment-text", "attachment-photo", "attachment-zip"]);
    }
  });

  it("rejects an invalid date before querying the repository", async () => {
    const repository = { search: vi.fn() };

    await expect(searchTelegramGroupHistory(
      repository,
      { from: "not-a-date" },
      context({ familyId: "family-1", groupId: "group-1", groupType: "external" }),
    )).rejects.toMatchObject({
      code: "AGENT_GROUP_HISTORY_DATE_INVALID",
    });
    expect(repository.search).not.toHaveBeenCalled();
  });

  describe("beyond a page of messages (#640)", () => {
    const group = context({ familyId: "family-1", groupId: "group-1", groupType: "external" });
    const period = { from: "2026-12-20T00:00:00Z", to: "2026-12-22T00:00:00Z", view: "topics" as const };

    it("tells the full number of matches and where a discussion began", async () => {
      const repository = { search: vi.fn().mockResolvedValue({ entries: [], nextBeforeSequence: null, threadRoot: "12", total: 57 }) };

      expect(await searchTelegramGroupHistory(repository, { limit: 1, threadOf: "15" }, group))
        .toEqual({ entries: [], nextBeforeSequence: null, threadRoot: "12", total: 57 });
      expect(repository.search).toHaveBeenCalledWith(expect.objectContaining({ groupId: "group-1", threadOf: "15" }));
    });

    it("sums up a period of this group with short first messages", async () => {
      const start = {
        actorId: "telegram:1", actorKind: "user", contentText: "ф".repeat(400), messageKind: "text", messageThreadId: null,
        replyToSequenceId: null, senderDisplayName: "Анна", senderUsername: "anna", sentAt: "2026-12-20T10:00:00.000Z", sequenceId: "12",
        telegramMessageId: "8400", telegramUserId: "101",
      } as const;
      const readTopics = vi.fn().mockResolvedValue({
        days: [{ date: "2026-12-20", messages: 3 }], messages: 3,
        topics: [{ lastAt: "2026-12-20T12:00:00.000Z", messages: 3, participants: 2, start }],
      });

      const result = await searchTelegramGroupHistory({ search: vi.fn() }, period, group, readTopics);

      expect(readTopics).toHaveBeenCalledWith({
        from: new Date(period.from), groupId: "group-1", limit: 15, timezone: "Europe/Moscow", to: new Date(period.to),
      });
      expect(result).toMatchObject({ daysTimezone: "Europe/Moscow", messages: 3, topics: [{ messages: 3, participants: 2, start: { sequence: "12", username: "anna" } }] });
      expect(JSON.stringify(result)).not.toContain("8400");
      expect((result as { topics: Array<{ start: { content: string } }> }).topics[0]!.start.content).toBe(`${"ф".repeat(300)}…`);
    });

    it.each([
      ["without a period", { view: "topics" as const }],
      ["over a period longer than a month", { ...period, from: "2026-10-01T00:00:00Z" }],
      ["with a filter it would ignore", { ...period, query: "кондиционер" }],
      ["with the ends of the period swapped", { ...period, from: period.to, to: period.from }],
    ])("refuses topics %s", async (_name, input) => {
      await expect(searchTelegramGroupHistory({ search: vi.fn() }, input, group, vi.fn()))
        .rejects.toMatchObject({ code: "AGENT_GROUP_HISTORY_TOPICS_INPUT_INVALID" });
    });
  });
});
