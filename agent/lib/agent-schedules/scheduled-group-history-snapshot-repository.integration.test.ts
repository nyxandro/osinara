/**
 * Scheduled external-group history snapshot PostgreSQL integration tests.
 *
 * Constructs covered:
 * - A claimed owner-approved external schedule reads one fixed retained-history window.
 * - Subsequent timeline writes cannot change already materialized chunks.
 * - Terminal failure removes run-bound snapshot data.
 * - A busy day reads back whole for saving, with each message's topic and file; only inside a live run.
 * - The 10 000-message cap is accepted (its preparation time is logged for V8), one more is refused.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { agentScheduleDispatchRepository } from "./agent-schedule-dispatch-repository.js";
import { externalAgentScheduleRepository } from "./external-agent-schedule-repository.js";
import { mergeScheduledGroupHistoryParts } from "./scheduled-group-history-chunker.js";
import { saveScheduledGroupHistory } from "./scheduled-group-history-save.js";
import { scheduledGroupHistorySnapshotRepository } from "./scheduled-group-history-snapshot-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

async function createClaimedSchedule() {
  const family = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ('History snapshot') RETURNING id",
  );
  const owner = await database().query<{ id: string }>(
    `INSERT INTO users (telegram_user_id, display_name)
     VALUES ('history-schedule-owner', 'Владелец') RETURNING id`,
  );
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
    [family.rows[0]!.id, owner.rows[0]!.id],
  );
  const group = await database().query<{ id: string }>(
    `INSERT INTO telegram_groups
       (family_id, telegram_chat_id, telegram_chat_type, title, type, message_mode)
     VALUES ($1, '-100-history-snapshot', 'supergroup', 'История', 'external', 'all')
     RETURNING id`,
    [family.rows[0]!.id],
  );
  const scheduledFor = new Date("2026-08-17T06:00:00.000Z");
  await externalAgentScheduleRepository.create(
    { familyId: family.rows[0]!.id, requestedBy: owner.rows[0]!.id },
    {
      capabilityAllowlist: [],
      firstRunAt: scheduledFor,
      historyWindowDays: 7,
      operationKey: "create-history-snapshot",
      recurrence: { kind: "once" },
      scenarioPrompt: "Прочитай весь snapshot и подготовь выжимку.",
      telegramChatId: "-100-history-snapshot",
      timezone: "Europe/Moscow",
      title: "Выжимка",
      userRequest: "Подготовь выжимку обсуждения за неделю",
    },
  );
  const jobs = await agentScheduleDispatchRepository.claimDue({
    leaseMilliseconds: 60_000,
    limit: 1,
    now: scheduledFor,
  });
  const session = await sessionRepository.prepareTurn({
    baseContinuationToken: "scheduled-history-snapshot",
    familyId: family.rows[0]!.id,
    groupId: group.rows[0]!.id,
    kind: "scheduled",
    now: scheduledFor,
    scope: "group",
    telegramForumTopicId: null,
    userId: null,
  });
  return { groupId: group.rows[0]!.id, job: jobs[0]!, scheduledFor, sessionId: session.id };
}

async function insertTimelineEntry(input: {
  content: string;
  groupId: string;
  sequence: number;
  sentAt: Date;
}): Promise<void> {
  await database().query(
    `INSERT INTO telegram_group_messages
       (group_id, telegram_message_id, telegram_user_id, sender_display_name,
        sender_is_bot, message_kind, content_text, sent_at, sequence_id, actor_kind, actor_id)
     VALUES ($1, $2, 'history-user', 'Участник', false, 'text', $3, $4, $2, 'user',
             'telegram:history-user')`,
    [input.groupId, input.sequence, input.content, input.sentAt],
  );
}

// One message per second from the start of the day before the run, all inside the 7-day window.
async function insertDay(groupId: string, count: number, content: string): Promise<void> {
  await database().query(
    `INSERT INTO telegram_group_messages
       (group_id, telegram_message_id, telegram_user_id, sender_display_name,
        sender_is_bot, message_kind, content_text, sent_at, sequence_id, actor_kind, actor_id)
     SELECT $1, n, 'history-user', 'Участник', false, 'text', $3::text || ' ' || n,
            '2026-08-16T00:00:00Z'::timestamptz + make_interval(secs => n), n, 'user',
            'telegram:history-user'
       FROM generate_series(1, $2::int) AS n`,
    [groupId, count, content],
  );
}

describeWithDatabase("scheduled group history snapshot repository", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE proactive_deliveries, agent_schedule_operations, agent_schedule_runs,
       agent_schedules, conversation_session_routes, conversation_sessions, telegram_groups,
       family_memberships, users, families CASCADE`,
    );
  });
  afterAll(async () => closeDatabase());

  it("freezes retained history and removes the snapshot when the run fails", async () => {
    const { groupId, job, scheduledFor, sessionId } = await createClaimedSchedule();
    await insertTimelineEntry({
      content: "Сообщение до snapshot",
      groupId,
      sentAt: new Date("2026-08-16T08:00:00.000Z"),
      sequence: 1,
    });

    await expect(scheduledGroupHistorySnapshotRepository.prepare({
      groupId,
      runId: job.runId,
      scheduleId: job.id,
    }))
      .resolves.toMatchObject({ chunkCount: 1, entryCount: 1 });
    await insertTimelineEntry({
      content: "Поздняя запись с временем внутри окна",
      groupId,
      sentAt: new Date("2026-08-16T09:00:00.000Z"),
      sequence: 2,
    });
    await agentScheduleDispatchRepository.markDispatchStarted(job, {
      applicationSessionId: sessionId,
    });

    const chunk = await scheduledGroupHistorySnapshotRepository.readChunk({
      cursor: null,
      groupId,
      runId: job.runId,
    });
    expect(chunk).toMatchObject({ done: true, entryCount: 1, nextCursor: null });
    expect(chunk.timeline).toContain("Сообщение до snapshot");
    // On the schedule's clock: PostgreSQL writes these moments itself, in UTC.
    expect(chunk.timeline).toContain('"sentAt":"2026-08-16T11:00:00+03:00"');
    expect(chunk.timeline).not.toContain("Поздняя запись");

    await agentScheduleDispatchRepository.failClaim(
      job,
      "AGENT_SCHEDULE_TEST_TERMINAL_FAILURE",
    );
    const persisted = await database().query(
      "SELECT 1 FROM agent_schedule_history_snapshots WHERE run_id = $1",
      [job.runId],
    );
    expect(persisted.rowCount).toBe(0);
    expect(scheduledFor.toISOString()).toBe(job.nextRunAt);
  });

  it("cleans a recovered pre-handoff snapshot when owner authorization was revoked", async () => {
    const { groupId, job, scheduledFor } = await createClaimedSchedule();
    await scheduledGroupHistorySnapshotRepository.prepare({
      groupId,
      runId: job.runId,
      scheduleId: job.id,
    });
    await database().query("UPDATE family_memberships SET role = 'member'");

    await expect(agentScheduleDispatchRepository.claimDue({
      leaseMilliseconds: 60_000,
      limit: 1,
      now: new Date(scheduledFor.getTime() + 61_000),
    })).resolves.toEqual([]);
    await expect(database().query(
      "SELECT 1 FROM agent_schedule_history_snapshots WHERE run_id = $1",
      [job.runId],
    )).resolves.toMatchObject({ rowCount: 0 });
    await expect(database().query(
      "SELECT status::text, error_code FROM agent_schedule_runs WHERE id = $1",
      [job.runId],
    )).resolves.toMatchObject({
      rows: [{ error_code: "AGENT_SCHEDULE_DESTINATION_REVOKED", status: "failed" }],
    });
  });

  it("reads a busy day back whole for saving, with each message's topic and file", async () => {
    const { groupId, job, sessionId } = await createClaimedSchedule();
    await insertDay(groupId, 2_278, "Сообщение");
    const longText = "я".repeat(20_000);
    await database().query(
      "UPDATE telegram_group_messages SET content_text = $2 WHERE group_id = $1 AND sequence_id = 3",
      [groupId, longText],
    );
    await database().query(
      `UPDATE telegram_group_messages
          SET message_kind = 'document', attachment_kind = 'document',
              attachment_file_id = 'file-' || sequence_id, attachment_file_name = 'doc-' || sequence_id || '.pdf',
              attachment_media_type = 'application/pdf', attachment_size = 1000
        WHERE group_id = $1 AND sequence_id % 20 = 0`,
      [groupId],
    );
    await database().query(
      "UPDATE telegram_group_messages SET message_thread_id = 7 WHERE group_id = $1 AND sequence_id = 6",
      [groupId],
    );
    await expect(scheduledGroupHistorySnapshotRepository.prepare({ groupId, runId: job.runId, scheduleId: job.id }))
      .resolves.toMatchObject({ entryCount: 2_278 });
    await agentScheduleDispatchRepository.markDispatchStarted(job, { applicationSessionId: sessionId });

    const window = await scheduledGroupHistorySnapshotRepository.readWindowForSave({ groupId, runId: job.runId });

    expect(window).toMatchObject({ entryCount: 2_278, timeZone: "Europe/Moscow" });
    const messages = mergeScheduledGroupHistoryParts(window.entries);
    expect(messages.map((message) => message.sequence)).toEqual(
      Array.from({ length: 2_278 }, (_, index) => String(index + 1)),
    );
    expect(messages[2]!.content).toBe(longText);
    expect(window.details.get("20")).toEqual({
      attachment: {
        fileId: "file-20",
        fileName: "doc-20.pdf",
        fileUniqueId: null,
        kind: "document",
        mediaType: "application/pdf",
        size: 1_000,
      },
      threadId: null,
    });
    expect(window.details.get("6")).toEqual({ attachment: null, threadId: "7" });
    expect(window.details.has("1")).toBe(false);

    const written: string[] = [];
    const result = await saveScheduledGroupHistory("archive/2026-08-16", {
      download: async (attachment) => Buffer.from(attachment.fileId),
      readWindow: async () => window,
      write: async (file) => {
        written.push(file.path);
      },
    });
    expect(result).toMatchObject({ filesSaved: 113, filesSkipped: 0, messages: 2_278 });
    expect(written.at(-1)).toBe("archive/2026-08-16/chat.txt");
  });

  it("does not read the window for saving outside its live run or for another group", async () => {
    const { groupId, job, sessionId } = await createClaimedSchedule();
    await insertDay(groupId, 3, "Сообщение");
    await scheduledGroupHistorySnapshotRepository.prepare({ groupId, runId: job.runId, scheduleId: job.id });

    // Prepared but not yet handed to the model: the run is only claimed.
    await expect(scheduledGroupHistorySnapshotRepository.readWindowForSave({ groupId, runId: job.runId }))
      .rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });
    await agentScheduleDispatchRepository.markDispatchStarted(job, { applicationSessionId: sessionId });
    await expect(scheduledGroupHistorySnapshotRepository.readWindowForSave({
      groupId: "00000000-0000-4000-8000-000000000000",
      runId: job.runId,
    })).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SCOPE_DENIED" });
  });

  it("takes a window at the 10 000-message cap", async () => {
    const { groupId, job } = await createClaimedSchedule();
    // Peak-day messages average about 115 characters (262 thousand over 2278).
    await insertDay(groupId, 10_000, "я".repeat(110));
    const started = performance.now();
    await expect(scheduledGroupHistorySnapshotRepository.prepare({ groupId, runId: job.runId, scheduleId: job.id }))
      .resolves.toMatchObject({ entryCount: 10_000 });
    console.info(JSON.stringify({
      code: "TEST_SCHEDULE_HISTORY_SNAPSHOT_TIMING",
      entries: 10_000,
      milliseconds: Math.round(performance.now() - started),
    }));
  });

  it("refuses a window one message over the cap instead of cutting it short", async () => {
    const { groupId, job } = await createClaimedSchedule();
    await insertDay(groupId, 10_001, "Сообщение");
    await expect(scheduledGroupHistorySnapshotRepository.prepare({ groupId, runId: job.runId, scheduleId: job.id }))
      .rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SNAPSHOT_TOO_LARGE" });
  });
});
