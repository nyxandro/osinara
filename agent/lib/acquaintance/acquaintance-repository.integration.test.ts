/**
 * Getting acquainted with a new person in PostgreSQL (#660).
 *
 * Constructs covered:
 * - The first answer is never followed by a question: a turn with the person must have completed before.
 * - One addition per conversation, counted by the person's own messages: the bot's night digest opens none.
 * - It lasts 30 days and at least five conversations, and never starts again for a person who came back.
 * - What the person already uses is not offered; neither is what the owner turned off for a guest.
 * - A topic is raised once; a second call in the turn, a parallel turn and an unknown topic are refused, and a
 *   repeated call after a crash finds its own result.
 * - «Не спрашивай» ends it for good; the welcome is claimed once.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { acquaintanceRepository, type AcquaintancePerson } from "./acquaintance-repository.js";

const integrationTestsEnabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const integrationDatabaseUrl = process.env.DATABASE_URL;

if (integrationTestsEnabled) {
  if (!integrationDatabaseUrl) {
    throw new Error("AGENT_TEST_DATABASE_CONFIG_MISSING: Для integration-тестов не задан DATABASE_URL");
  }
  if (!new URL(integrationDatabaseUrl).pathname.slice(1).endsWith("_test")) {
    throw new Error("AGENT_TEST_DATABASE_UNSAFE: Integration-тесты разрешены только для БД с суффиксом _test");
  }
}

const describeWithDatabase = integrationTestsEnabled ? describe : describe.skip;

const NOW = new Date("2027-01-10T12:00:00Z");
const CHAT = "700";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const ago = (milliseconds: number) => new Date(NOW.getTime() - milliseconds);

let person: AcquaintancePerson;
let conversationId: string;
let sequence = 0;

async function newcomer(joined: Date): Promise<void> {
  const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
  const user = await database().query<{ id: string }>(
    "INSERT INTO users (telegram_user_id, display_name, created_at) VALUES ($1, 'Анна', $2) RETURNING id", [CHAT, joined],
  );
  const familyId = family.rows[0]!.id;
  const userId = user.rows[0]!.id;
  await database().query("INSERT INTO family_memberships (family_id, user_id, role, created_at) VALUES ($1, $2, 'member', $3)", [familyId, userId, joined]);
  const conversation = await database().query<{ id: string }>(
    "SELECT id FROM application_conversations WHERE owner_user_id = $1", [userId],
  );
  conversationId = conversation.rows[0]!.id;
  person = { familyId, telegramChatId: CHAT, userId };
}

async function message(sentAt: Date, options: { readonly bot?: boolean; readonly kind?: string } = {}): Promise<void> {
  sequence += 1;
  const bot = options.bot === true;
  await database().query(
    `INSERT INTO telegram_group_messages
       (telegram_message_id, telegram_user_id, sender_display_name, sender_is_bot, message_kind, content_text, sent_at,
        sequence_id, actor_kind, actor_id, conversation_id)
     VALUES ($1, $2, 'имя', $3, $4, 'текст', $5, $1, $6, $7, $8)`,
    [sequence, bot ? null : CHAT, bot, options.kind ?? "text", sentAt, bot ? "agent_self" : "user", bot ? "agent:self" : CHAT, conversationId],
  );
}

/** A completed turn with the person, as the journal keeps it. */
async function answered(id: string): Promise<void> {
  const session = await database().query<{ id: string }>(
    `INSERT INTO conversation_sessions (thread_id, generation, family_id, owner_user_id, scope, conversation_key,
                                        continuation_token, started_at, last_activity_at, kind)
     VALUES (gen_random_uuid(), 0, $1, $2, 'personal', $3, $3, now(), now(), 'canonical') RETURNING id`,
    [person.familyId, person.userId, id],
  );
  await database().query(
    "INSERT INTO agent_session_state (session_id, application_session_id, source) VALUES ($1, $2, 'runtime')", [id, session.rows[0]!.id],
  );
  await database().query(
    `INSERT INTO agent_turns (id, session_id, sequence, kind, status, auth, channel, input, completed_at)
     VALUES ($1, $2, 0, 'conversation', 'completed', '{}', '{}', '{}', now())`,
    [`turn_${"0".repeat(25)}${id.slice(-1)}`, id],
  );
}

const topicsOf = async (now = NOW) => (await acquaintanceRepository.load(person, now))?.available?.map(({ id }) => id) ?? null;
const raise = (topic: string, options: { readonly at?: Date; readonly call?: string; readonly turn?: string } = {}) =>
  acquaintanceRepository.raise(person, {
    about: "в каком городе", callId: options.call ?? "call-1", topic, turnId: options.turn ?? "turn-1",
  }, options.at ?? NOW);

describeWithDatabase("acquaintance", () => {
  beforeEach(async () => {
    sequence = 0;
    await database().query(
      `TRUNCATE acquaintances, guest_accounts, invitations, reminders, reminder_timezone_waits, agent_schedules,
         agent_session_state, conversation_sessions, telegram_group_messages, family_memberships, users, families CASCADE`,
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("keeps the first answer free and allows an addition after it", async () => {
    await newcomer(ago(HOUR));
    await message(ago(MINUTE));
    expect(await acquaintanceRepository.load(person, NOW)).toMatchObject({ available: null, raised: [] });

    await answered("session-1");
    expect((await topicsOf())?.[0]).toBe("city");
  });

  it("allows one addition per conversation, counted by the person's own messages", async () => {
    await newcomer(ago(DAY));
    await answered("session-1");
    await message(ago(10 * MINUTE));
    await raise("city", { at: ago(9 * MINUTE) });

    await message(ago(4 * MINUTE));
    expect(await topicsOf()).toBeNull();

    // The bot's own message after a long silence opens no new conversation.
    const later = new Date(NOW.getTime() + 2 * HOUR);
    await message(later, { bot: true });
    await message(new Date(NOW.getTime() + 2.5 * HOUR));
    expect(await topicsOf(later)).toBeNull();

    const nextDay = new Date(NOW.getTime() + 20 * HOUR);
    await message(nextDay);
    const topics = await topicsOf(nextDay);
    expect(topics).toContain("address");
    expect(topics).not.toContain("city");
  });

  it("takes a member who long wrote only in the family group for no newcomer", async () => {
    await newcomer(ago(200 * DAY));
    await answered("session-1");
    await message(ago(MINUTE));
    expect(await acquaintanceRepository.load(person, NOW)).toBeNull();
  });

  it("lasts thirty days and at least five conversations", async () => {
    await newcomer(ago(31 * DAY));
    await acquaintanceRepository.claimWelcome(person.userId, ago(31 * DAY - MINUTE), { returned: false });
    await answered("session-1");
    await message(ago(30 * DAY));
    await message(ago(MINUTE));
    expect(await topicsOf()).not.toBeNull();

    for (const days of [20, 15, 10, 5]) await message(ago(days * DAY));
    // The order of writing is the order of the conversation.
    await database().query(
      `UPDATE telegram_group_messages m SET sequence_id = 100 + n.position
         FROM (SELECT id, row_number() OVER (ORDER BY sent_at) AS position FROM telegram_group_messages) n WHERE n.id = m.id`,
    );
    expect(await acquaintanceRepository.load(person, NOW)).toBeNull();
    // Written down, so the next turns of a person who is not new ask by key and count nothing.
    const kept = await database().query("SELECT end_reason FROM acquaintances");
    expect(kept.rows).toEqual([{ end_reason: "finished" }]);
    await database().query("DELETE FROM telegram_group_messages");
    expect(await acquaintanceRepository.load(person, NOW)).toBeNull();
  });

  it("never starts again for a person who asked to stop", async () => {
    await newcomer(ago(DAY));
    await answered("session-1");
    await message(ago(MINUTE));
    await acquaintanceRepository.stop(person.userId, NOW);
    expect(await acquaintanceRepository.load(person, NOW)).toBeNull();
    await expect(raise("city")).resolves.toBe(false);

  });

  it("knows a person who came back by what is stored", async () => {
    await newcomer(ago(MINUTE));
    expect(await acquaintanceRepository.hasReturned(person.userId)).toBe(false);
    await database().query(
      `WITH host AS (INSERT INTO families (name) VALUES ('Хозяева') RETURNING id)
       INSERT INTO guest_accounts (user_id, guest_family_id, host_family_id, status, created_at)
       SELECT $1, $2, host.id, 'active', $3 FROM host`,
      [person.userId, person.familyId, ago(MINUTE)],
    );
    expect(await acquaintanceRepository.hasReturned(person.userId)).toBe(false);
    // The owner closed the access and opened it again: the account stays, the membership is new.
    await database().query("UPDATE guest_accounts SET created_at = $1", [ago(30 * DAY)]);
    expect(await acquaintanceRepository.hasReturned(person.userId)).toBe(true);

    await database().query("DELETE FROM guest_accounts");
    await database().query(
      "INSERT INTO audit_events (family_id, actor_user_id, event_type, subject_id, metadata) VALUES ($1, $2, 'member.removed', $2, '{}')",
      [person.familyId, person.userId],
    );
    expect(await acquaintanceRepository.hasReturned(person.userId)).toBe(true);
  });

  it("offers nothing the person already uses or cannot use", async () => {
    await newcomer(ago(DAY));
    await answered("session-1");
    await message(ago(3 * MINUTE), { kind: "document" });
    await message(ago(2 * MINUTE), { kind: "voice" });
    await message(ago(MINUTE));
    await database().query("INSERT INTO user_notification_settings (user_id, timezone, timezone_source, timezone_set_at) VALUES ($1, 'Europe/Moscow', 'person', now())", [person.userId]);
    const topics = await topicsOf();
    expect(topics).toContain("reminders");
    for (const used of ["city", "files", "voice", "portrait", "memory"]) expect(topics).not.toContain(used);

    await database().query(
      `WITH host AS (INSERT INTO families (name) VALUES ('Хозяева') RETURNING id)
       INSERT INTO guest_accounts (user_id, guest_family_id, host_family_id, status, disabled_tools)
       SELECT $1, $2, host.id, 'active', '{manage_reminder}' FROM host`,
      [person.userId, person.familyId],
    );
    const limited = await topicsOf();
    expect(limited).not.toContain("reminders");
    expect(limited).not.toContain("routine");
  });

  it("raises a topic once and refuses what may not be raised", async () => {
    await newcomer(ago(DAY));
    await answered("session-1");
    await message(ago(MINUTE));
    await expect(raise("weather")).resolves.toBe(false);

    await expect(raise("city")).resolves.toBe(true);
    await expect(raise("city")).resolves.toBe(true);
    await expect(raise("address", { call: "call-2" })).resolves.toBe(false);
    await expect(raise("address", { call: "call-3", turn: "turn-2" })).resolves.toBe(false);
    expect((await acquaintanceRepository.load(person, NOW))?.raised).toMatchObject([{ about: "в каком городе", topic: "city" }]);
  });

  it("gives two turns at once a single permission", async () => {
    await newcomer(ago(DAY));
    await answered("session-1");
    await message(ago(MINUTE));
    const results = await Promise.all([
      raise("city", { call: "a", turn: "turn-a" }), raise("address", { call: "b", turn: "turn-b" }),
    ]);
    expect(results.sort()).toEqual([false, true]);
  });

  it("offers to say what it understood after a week and three facts", async () => {
    await newcomer(ago(8 * DAY));
    await answered("session-1");
    await message(ago(MINUTE));
    expect(await topicsOf()).not.toContain("portrait");
    await database().query(
      `INSERT INTO behavior_preferences (conversation_id, content, revision, last_source_sequence, last_operation_hash)
       VALUES ($1, $2, 1, -1, repeat('0', 64))`,
      [conversationId, "На «вы»\nКоротко\nЧаще по работе"],
    );
    expect(await topicsOf()).toContain("portrait");
  });

  it("claims the welcome once for each time the person was let in", async () => {
    await newcomer(ago(MINUTE));
    expect(await acquaintanceRepository.claimWelcome(person.userId, NOW, { returned: false })).toBe(true);
    expect(await acquaintanceRepository.claimWelcome(person.userId, NOW, { returned: false })).toBe(false);

    const back = new Date(NOW.getTime() + 5 * DAY);
    await database().query("UPDATE family_memberships SET created_at = $2 WHERE user_id = $1", [person.userId, back]);
    expect(await acquaintanceRepository.claimWelcome(person.userId, new Date(back.getTime() + MINUTE), { returned: true })).toBe(true);
    // The claim of a returned member ends the acquaintance with it: no crash can come in between.
    expect(await acquaintanceRepository.load(person, new Date(back.getTime() + 2 * MINUTE))).toBeNull();
  });

  it("greets nobody by an old link", async () => {
    await newcomer(ago(3 * DAY));
    expect(await acquaintanceRepository.claimWelcome(person.userId, NOW, { returned: false })).toBe(false);
  });
});
