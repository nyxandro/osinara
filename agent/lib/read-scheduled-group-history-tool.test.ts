/**
 * Run-bound scheduled group history reader tests.
 *
 * Constructs covered:
 * - The tool derives run identity only from verified scheduled auth.
 * - Opaque cursors are forwarded without model-selected group, dates, path, or limit.
 * - A save writes into the run's own group folder under per-call operation keys; reading and saving
 *   are one or the other, never both in one call.
 */
import type { ToolContext } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { z } from "zod";

const readChunk = vi.hoisted(() => vi.fn());
const readWindowForSave = vi.hoisted(() => vi.fn());
const writeBinary = vi.hoisted(() => vi.fn());
const downloadTelegramAttachment = vi.hoisted(() => vi.fn());

vi.mock("./agent-schedules/scheduled-group-history-snapshot-repository.js", () => ({
  scheduledGroupHistorySnapshotRepository: { readChunk, readWindowForSave },
}));
vi.mock("./workspaces/workspace-binary-repository.js", () => ({ workspaceBinaryRepository: { writeBinary } }));
vi.mock("./attachments/telegram-attachment-download.js", () => ({ downloadTelegramAttachment }));

import readScheduledGroupHistory from "./tools/read_scheduled_group_history.js";

function principal(attributes: Record<string, unknown>) {
  return {
    attributes,
    authenticator: "telegram" as const,
    principalId: "owner-1",
    principalType: "user" as const,
  };
}

function context(
  currentAttributes: Record<string, unknown> | null,
  initiatorAttributes: Record<string, unknown> | null = currentAttributes,
): ToolContext {
  return {
    callId: "call-1",
    session: {
      id: "session-1",
      auth: {
        current: currentAttributes === null ? null : principal(currentAttributes),
        initiator: initiatorAttributes === null ? null : principal(initiatorAttributes),
      },
    },
  } as ToolContext;
}

function scheduledAttributes(overrides: Record<string, unknown> = {}) {
  return {
    groupId: "group-1",
    groupType: "external",
    memoryScopes: ["group"],
    scheduledGroupHistory: "enabled",
    scheduledRunId: "run-1",
    ...overrides,
  };
}

// What the dispatcher gives an external group's scheduled run (`scheduledAuth`).
function scheduledRunAttributes() {
  return scheduledAttributes({
    familyId: "family-1",
    role: "external",
    telegramChatId: "-1001",
    telegramChatType: "supergroup",
  });
}

describe("read_scheduled_group_history", () => {
  beforeEach(() => {
    for (const mock of [readChunk, readWindowForSave, writeBinary, downloadTelegramAttachment]) mock.mockReset();
  });

  it("saves the run's window into its own group folder, files first and chat.txt last", async () => {
    readWindowForSave.mockResolvedValue({
      details: new Map([["1", {
        attachment: { fileId: "f-1", fileName: "a.pdf", fileUniqueId: null, kind: "document", mediaType: "application/pdf", size: 10 },
        threadId: null,
      }]]),
      entries: [{
        actor: "user", content: "Вот", displayName: "Иван", kind: "document", replyToSequence: null,
        sentAt: "2026-12-06T06:15:00+00:00", sequence: "1", username: null,
      }],
      entryCount: 1,
      timeZone: "Europe/Moscow",
      windowEnd: "2026-12-06T21:00:00.000Z",
      windowStart: "2026-12-05T21:00:00.000Z",
    });
    downloadTelegramAttachment.mockResolvedValue(Buffer.from("pdf"));

    await expect(readScheduledGroupHistory.execute({ save: { folder: "archive/2026-12-06" } }, context(scheduledRunAttributes())))
      .resolves.toMatchObject({ chatFile: "archive/2026-12-06/chat.txt", filesSaved: 1, messages: 1 });

    expect(readWindowForSave).toHaveBeenCalledWith({ groupId: "group-1", runId: "run-1" });
    expect(writeBinary.mock.calls.map(([auth, file]) => [auth.groupId, file.scope, file.path, file.operationKey])).toEqual([
      ["group-1", "group", "archive/2026-12-06/files/1-a.pdf", "session-1:call-1:archive/2026-12-06/files/1-a.pdf"],
      ["group-1", "group", "archive/2026-12-06/chat.txt", "session-1:call-1:archive/2026-12-06/chat.txt"],
    ]);
    expect(readChunk).not.toHaveBeenCalled();
  });

  it("refuses a save outside its scheduled run before touching the snapshot or the folder", async () => {
    await expect(readScheduledGroupHistory.execute({ save: { folder: "day" } }, context({
      groupId: "group-1",
      groupType: "external",
    }))).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });
    expect(readWindowForSave).not.toHaveBeenCalled();
    expect(writeBinary).not.toHaveBeenCalled();
  });

  it("takes either a cursor or a save, not both", () => {
    const schema = readScheduledGroupHistory.inputSchema as z.ZodType;
    expect(schema.safeParse({}).success).toBe(true);
    expect(schema.safeParse({ save: { folder: "day" } }).success).toBe(true);
    expect(schema.safeParse({ cursor: "8f9a3c1e-2b4d-4e6f-8a1b-3c5d7e9f1a2b", save: { folder: "day" } }).success).toBe(false);
  });

  it("reads the initial chunk for the verified scheduled run", async () => {
    readChunk.mockResolvedValue({ done: false, nextCursor: "cursor-2", timeline: "timeline" });

    await readScheduledGroupHistory.execute({}, context(scheduledAttributes()));

    expect(readChunk).toHaveBeenCalledWith({ cursor: null, groupId: "group-1", runId: "run-1" });
  });

  it("rejects an ordinary external turn before repository access", async () => {
    await expect(readScheduledGroupHistory.execute({}, context({
      groupId: "group-1",
      groupType: "external",
    }))).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });
    expect(readChunk).not.toHaveBeenCalled();
  });

  it("rejects initiator-only scheduled history before repository access", async () => {
    await expect(readScheduledGroupHistory.execute(
      {},
      context(null, scheduledAttributes()),
    )).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });

    expect(readChunk).not.toHaveBeenCalled();
  });

  it("rejects an ordinary current caller even when the initiator is scheduled", async () => {
    await expect(readScheduledGroupHistory.execute({}, context(
      { groupId: "group-1", groupType: "external", memoryScopes: ["group"] },
      scheduledAttributes(),
    ))).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });

    expect(readChunk).not.toHaveBeenCalled();
  });

  it("rejects mismatched scheduled run identity before repository access", async () => {
    await expect(readScheduledGroupHistory.execute({}, context(
      scheduledAttributes({ scheduledRunId: "run-2" }),
      scheduledAttributes(),
    ))).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });

    expect(readChunk).not.toHaveBeenCalled();
  });

  it("rejects mismatched scheduled group identity before repository access", async () => {
    await expect(readScheduledGroupHistory.execute({}, context(
      scheduledAttributes({ groupId: "group-2" }),
      scheduledAttributes(),
    ))).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });

    expect(readChunk).not.toHaveBeenCalled();
  });
});
