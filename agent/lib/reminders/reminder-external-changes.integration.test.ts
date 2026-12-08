/**
 * PostgreSQL tests of reminder changes that come from an external calendar (#596).
 *
 * Constructs covered:
 * - A calendar's delete deletes the reminder; one being delivered waits for the next minute.
 * - A calendar's edit moves, renames and re-repeats the reminder; a series moved into the past continues
 *   from its next run; a one-time reminder moved into the past is refused; delivered and missing ones stay.
 * - A person's own event becomes a personal reminder in the author's chat, or a family one in the earliest
 *   family group; without the author's zone, without a family group or in the past it is not created.
 * - The journal carries the caller's source label, and a created reminder the event mark `time: 'event'`.
 * - A calendar edit and a model write of one reminder in the same minute keep both changes.
 * - The reminders a calendar profile shows: personal ones of its owner, or the family's.
 */
import type { PoolClient } from "pg";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import {
  applyExternalEdit,
  createReminderFromExternalEvent,
  deleteReminderFromExternal,
  listRemindersForExternalCopies,
} from "./reminder-external-changes.js";
import { reminderRepository } from "./reminder-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const NOW = new Date("2027-02-03T09:00:00Z");
const SOURCE = "external_calendar";

interface Fixture {
  familyId: string;
  groupId: string;
  ownerId: string;
}

async function createFixture(): Promise<Fixture> {
  const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Календарь') RETURNING id");
  const familyId = family.rows[0]!.id;
  const owner = await database().query<{ id: string }>(
    "INSERT INTO users (telegram_user_id, display_name) VALUES ('external-owner', 'Владелец') RETURNING id",
  );
  const ownerId = owner.rows[0]!.id;
  await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, ownerId]);
  await database().query(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode, created_at)
     VALUES ($1, '-100-later', 'Поздняя', 'family_private', 'addressed_only', now()),
            ($1, '-100-first', 'Первая', 'family_private', 'addressed_only', now() - interval '1 day')`,
    [familyId],
  );
  const group = await database().query<{ id: string }>("SELECT id FROM telegram_groups WHERE telegram_chat_id = '-100-first'");
  await database().query(
    "INSERT INTO user_notification_settings (user_id, timezone, timezone_source, timezone_set_at) VALUES ($1, 'Europe/Moscow', 'person', now())",
    [ownerId],
  );
  return { familyId, groupId: group.rows[0]!.id, ownerId };
}

async function personalReminder(fixture: Fixture, input: { status?: string; unit?: string } = {}): Promise<string> {
  const reminder = await database().query<{ id: string }>(
    `INSERT INTO reminders
       (family_id, owner_user_id, author_user_id, scope, content, timezone, telegram_chat_id,
        recurrence_unit, recurrence_interval, recurrence_anchor_local, due_at, available_at, status,
        lease_token, lease_expires_at)
     VALUES ($1, $2, $2, 'personal', $3, 'Europe/Moscow', 'external-owner', $4::reminder_recurrence_unit, $5,
             '2027-02-05 10:00', '2027-02-05T07:00:00Z', '2027-02-05T07:00:00Z', $6::reminder_status,
             CASE WHEN $6 = 'leased' THEN gen_random_uuid() END,
             CASE WHEN $6 = 'leased' THEN now() + interval '5 minutes' END)
     RETURNING id`,
    [fixture.familyId, fixture.ownerId, "Позвонить в банк\nНомер в заметках", input.unit ?? null, input.unit ? 1 : null, input.status ?? "active"],
  );
  return reminder.rows[0]!.id;
}

async function reminderRow(id: string) {
  const result = await database().query<{
    anchor: string; content: string; due_at: Date; group_id: string | null; recurrence_interval: number | null;
    recurrence_unit: string | null; scope: string; telegram_chat_id: string;
  }>(
    `SELECT content, due_at, recurrence_unit::text AS recurrence_unit, recurrence_interval, scope::text AS scope,
            group_id, telegram_chat_id, to_char(recurrence_anchor_local, 'YYYY-MM-DD"T"HH24:MI:SS') AS anchor
     FROM reminders WHERE id = $1`,
    [id],
  );
  return result.rows[0];
}

async function auditOf(reminderId: string, eventType: string): Promise<Record<string, unknown> | undefined> {
  const audit = await database().query<{ metadata: Record<string, unknown> }>(
    "SELECT metadata FROM audit_events WHERE event_type = $1 AND subject_id = $2",
    [eventType, reminderId],
  );
  return audit.rows[0]?.metadata;
}

async function inTransaction<T>(work: (tx: PoolClient) => Promise<T>): Promise<T> {
  const tx = await database().connect();
  try {
    await tx.query("BEGIN");
    const value = await work(tx);
    await tx.query("COMMIT");
    return value;
  } catch (error) {
    await tx.query("ROLLBACK");
    throw error;
  } finally {
    tx.release();
  }
}

describeWithDatabase("reminder changes from an external calendar", () => {
  beforeEach(async () => {
    await database().query(
      `TRUNCATE reminders, user_notification_settings, telegram_groups, family_memberships, users, families,
                audit_events CASCADE`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("deletes a reminder, but not while it is being delivered", async () => {
    const fixture = await createFixture();
    const base = { actorUserId: fixture.ownerId, familyId: fixture.familyId, source: SOURCE };
    const leased = await personalReminder(fixture, { status: "leased" });
    expect(await inTransaction((tx) => deleteReminderFromExternal(tx, { ...base, reminderId: leased }))).toBe("busy");
    expect(await reminderRow(leased)).toBeDefined();

    const active = await personalReminder(fixture);
    expect(await inTransaction((tx) => deleteReminderFromExternal(tx, { ...base, reminderId: active }))).toBe("deleted");
    expect(await reminderRow(active)).toBeUndefined();
    expect(await auditOf(active, "reminder.deleted")).toMatchObject({ scope: "personal", source: SOURCE });
  });

  it("moves and renames a reminder", async () => {
    const fixture = await createFixture();
    const reminderId = await personalReminder(fixture);
    const result = await inTransaction((tx) => applyExternalEdit(tx, {
      actorUserId: fixture.ownerId,
      edit: { content: "Позвонить в банк до обеда\nНомер в заметках", schedule: { recurrence: null, startLocal: "2027-02-06T12:00:00" } },
      familyId: fixture.familyId,
      now: NOW,
      reminderId,
      source: SOURCE,
    }));
    expect(result).toBe("applied");
    expect(await reminderRow(reminderId)).toMatchObject({
      anchor: "2027-02-06T12:00:00",
      content: "Позвонить в банк до обеда\nНомер в заметках",
      due_at: new Date("2027-02-06T09:00:00Z"),
      recurrence_unit: null,
    });
    expect(await auditOf(reminderId, "reminder.updated")).toMatchObject({ source: SOURCE });
  });

  it("continues a series moved into the past from its next run and anchors «last day» at 31", async () => {
    const fixture = await createFixture();
    const weekly = await personalReminder(fixture, { unit: "weekly" });
    const base = { actorUserId: fixture.ownerId, familyId: fixture.familyId, now: NOW, source: SOURCE };
    await inTransaction((tx) => applyExternalEdit(tx, {
      ...base,
      edit: { schedule: { recurrence: { anchorDay: 1, anchorMonth: 2, recurrence: { interval: 1, unit: "weekly" } }, startLocal: "2027-02-01T11:00:00" } },
      reminderId: weekly,
    }));
    expect(await reminderRow(weekly)).toMatchObject({
      anchor: "2027-02-01T11:00:00", due_at: new Date("2027-02-08T08:00:00Z"), recurrence_interval: 1, recurrence_unit: "weekly",
    });

    const monthly = await personalReminder(fixture, { unit: "monthly" });
    await inTransaction((tx) => applyExternalEdit(tx, {
      ...base,
      edit: { schedule: { recurrence: { anchorDay: 31, anchorMonth: 2, recurrence: { interval: 1, unit: "monthly" } }, startLocal: "2027-02-28T10:00:00" } },
      reminderId: monthly,
    }));
    expect(await reminderRow(monthly)).toMatchObject({
      anchor: "2027-01-31T10:00:00", due_at: new Date("2027-02-28T07:00:00Z"), recurrence_unit: "monthly",
    });
  });

  it("refuses a one-time reminder moved into the past and leaves delivered and missing ones alone", async () => {
    const fixture = await createFixture();
    const reminderId = await personalReminder(fixture);
    const base = { actorUserId: fixture.ownerId, familyId: fixture.familyId, now: NOW, source: SOURCE };
    expect(await inTransaction((tx) => applyExternalEdit(tx, { ...base, edit: { schedule: { recurrence: null, startLocal: "2027-02-02T10:00:00" } }, reminderId })))
      .toEqual({ unsupported: "past" });
    expect((await reminderRow(reminderId))!.due_at).toEqual(new Date("2027-02-05T07:00:00Z"));

    const delivered = await personalReminder(fixture, { status: "completed" });
    expect(await inTransaction((tx) => applyExternalEdit(tx, { ...base, edit: { content: "x" }, reminderId: delivered }))).toBe("delivered");
    expect(await inTransaction((tx) => applyExternalEdit(tx, { ...base, edit: { content: "x" }, reminderId: "00000000-0000-4000-8000-000000000000" })))
      .toBe("missing");
    const leased = await personalReminder(fixture, { status: "leased" });
    expect(await inTransaction((tx) => applyExternalEdit(tx, { ...base, edit: { content: "x" }, reminderId: leased }))).toBe("busy");
  });

  it("makes a person's event a personal reminder in their chat, marked as the event's time", async () => {
    const fixture = await createFixture();
    const created = await inTransaction((tx) => createReminderFromExternalEvent(tx, {
      actorUserId: fixture.ownerId,
      authorUserId: fixture.ownerId,
      content: "Купить хлеб",
      familyId: fixture.familyId,
      now: NOW,
      recurrence: null,
      scope: "personal",
      source: SOURCE,
      start: { instant: new Date("2027-02-04T15:00:00Z") },
    }));
    const reminderId = (created as { reminderId: string }).reminderId;
    expect(await reminderRow(reminderId)).toMatchObject({
      anchor: "2027-02-04T18:00:00", group_id: null, scope: "personal", telegram_chat_id: "external-owner",
    });
    expect(await auditOf(reminderId, "reminder.created")).toEqual({ recurrence: "once", scope: "personal", source: SOURCE, time: "event" });
  });

  it("sends a family event to the earliest family group at the local time the calendar chose", async () => {
    const fixture = await createFixture();
    const created = await inTransaction((tx) => createReminderFromExternalEvent(tx, {
      actorUserId: fixture.ownerId,
      authorUserId: fixture.ownerId,
      content: "День рождения мамы",
      familyId: fixture.familyId,
      now: NOW,
      recurrence: { anchorDay: 10, anchorMonth: 3, recurrence: { interval: 1, unit: "yearly" } },
      scope: "family",
      source: SOURCE,
      start: { local: "2026-03-10T09:00:00" },
    })) as { reminderId: string };
    expect(await reminderRow(created.reminderId)).toMatchObject({
      due_at: new Date("2027-03-10T06:00:00Z"), group_id: fixture.groupId, scope: "family", telegram_chat_id: "-100-first",
    });
  });

  it("creates nothing without the author's zone, without a family group or for a one-time event in the past", async () => {
    const fixture = await createFixture();
    const base = {
      actorUserId: fixture.ownerId, authorUserId: fixture.ownerId, content: "Купить хлеб", familyId: fixture.familyId,
      now: NOW, recurrence: null, source: SOURCE,
    };
    expect(await inTransaction((tx) => createReminderFromExternalEvent(tx, { ...base, scope: "personal", start: { instant: new Date("2027-02-01T10:00:00Z") } })))
      .toBe("past");
    await database().query("DELETE FROM telegram_groups");
    expect(await inTransaction((tx) => createReminderFromExternalEvent(tx, { ...base, scope: "family", start: { instant: new Date("2027-02-04T10:00:00Z") } })))
      .toBe("no_family_group");
    await database().query("DELETE FROM user_notification_settings");
    expect(await inTransaction((tx) => createReminderFromExternalEvent(tx, { ...base, scope: "personal", start: { instant: new Date("2027-02-04T10:00:00Z") } })))
      .toBe("settings_missing");
    expect((await database().query("SELECT 1 FROM reminders")).rowCount).toBe(0);
  });

  it("keeps both a calendar edit and a model write of one reminder made in the same minute", async () => {
    const fixture = await createFixture();
    const reminderId = await personalReminder(fixture);
    const auth = {
      familyId: fixture.familyId, forumTopicId: null, groupId: null, groupType: null, messageThreadId: null,
      role: "owner" as const, telegramChatId: "external-owner", telegramChatType: "private" as const, userId: fixture.ownerId,
    };
    const tx = await database().connect();
    let modelWrite: Promise<unknown> | undefined;
    const finished: string[] = [];
    try {
      await tx.query("BEGIN");
      expect(await applyExternalEdit(tx, {
        actorUserId: fixture.ownerId,
        edit: { schedule: { recurrence: null, startLocal: "2027-02-06T12:00:00" } },
        familyId: fixture.familyId,
        now: NOW,
        reminderId,
        source: SOURCE,
      })).toBe("applied");
      // The model's write arrives while the calendar's edit is not committed: it waits for the row.
      modelWrite = reminderRepository.update(auth, reminderId, { content: "Позвонить в банк и в страховую", operationKey: "call-1" })
        .then(() => finished.push("model"));
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(finished).toEqual([]);
      await tx.query("COMMIT");
    } finally {
      tx.release();
    }
    await modelWrite;
    expect(await reminderRow(reminderId)).toMatchObject({
      anchor: "2027-02-06T12:00:00",
      content: "Позвонить в банк и в страховую",
      due_at: new Date("2027-02-06T09:00:00Z"),
    });
  });

  it("lists the reminders a calendar profile shows", async () => {
    const fixture = await createFixture();
    const own = await personalReminder(fixture);
    await personalReminder(fixture, { status: "completed" });
    const familyReminder = await database().query<{ id: string }>(
      `INSERT INTO reminders (family_id, author_user_id, group_id, scope, content, timezone, telegram_chat_id,
                              recurrence_anchor_local, due_at, available_at)
       VALUES ($1, $2, $3, 'family', 'Дача', 'Europe/Moscow', '-100-first', '2027-02-05 10:00', '2027-02-05T07:00:00Z',
               '2027-02-05T07:00:00Z')
       RETURNING id`,
      [fixture.familyId, fixture.ownerId, fixture.groupId],
    );

    const personal = await listRemindersForExternalCopies({ familyId: fixture.familyId, ownerUserId: fixture.ownerId, scope: "personal" });
    const family = await listRemindersForExternalCopies({ familyId: fixture.familyId, ownerUserId: null, scope: "family" });

    expect(personal.map(({ id }) => id)).toEqual([own]);
    expect(personal[0]).toMatchObject({ anchorLocal: "2027-02-05T10:00:00", dueLocal: "2027-02-05T10:00:00", recurrence: null, timezone: "Europe/Moscow" });
    expect(family.map(({ id }) => id)).toEqual([familyReminder.rows[0]!.id]);
  });
});
