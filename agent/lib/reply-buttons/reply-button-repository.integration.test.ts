/**
 * Reply button persistence integration tests.
 *
 * Constructs covered:
 * - One staged set per turn: a replay of its delivery finds it again with the same token and
 *   records the text of the message once more.
 * - A press is claimed once, by the addressee, in the set's own chat and message; the same callback
 *   finds its claim again after a crash; anyone else is refused without consuming it.
 * - A set whose message went out before its number was saved still accepts its press.
 * - The addressee's message dismisses only the sets they could tap before writing it, and leaves a
 *   set whose tap arrived earlier and still waits to be decided.
 * - A reminder's set carries its text.
 * - A set keeps the words its message actually went out with when they replace the staged ones.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { reminderOfferContextRepository } from "../reminder-offers/reminder-offer-context.js";
import { sessionRepository } from "../sessions/session-repository.js";
import { replyButtonRepository } from "./reply-button-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) throw new Error("AGENT_TEST_DATABASE_UNSAFE");
const describeWithDatabase = enabled ? describe : describe.skip;

const ROWS = [[{ color: "green" as const, text: "✅ Да" }, { text: "❌ Нет" }]];
const TARGET = { addresseeTelegramUserId: "101", telegramChatId: "101", telegramChatType: "private" as const };
const TOKEN = "AbCdEfGhIjKlMnOpQrStUv";

async function stageTurn(turnId: string, token: string = TOKEN, target = TARGET, messageText = "Берём?") {
  return await replyButtonRepository.stageForTurn({
    ...target, agentSessionId: "wrun_1", agentTurnId: turnId, buttons: ROWS, messageText, token,
  });
}

async function delivered(turnId: string, messageId: string, token: string = TOKEN) {
  const set = await stageTurn(turnId, token);
  await replyButtonRepository.activate(set.id, messageId, []);
  return set;
}

function pressOf(overrides: Partial<Parameters<typeof replyButtonRepository.claimPress>[0]> = {}) {
  return replyButtonRepository.claimPress({
    callbackQueryId: "cb-1", index: 0, pressedByTelegramUserId: "101",
    telegramChatId: "101", telegramMessageId: "50", token: TOKEN, ...overrides,
  });
}

describeWithDatabase("reply button repository", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_reply_button_sets, telegram_ingress_updates, telegram_ingress_queues, conversation_session_routes, conversation_sessions, family_memberships, users, families CASCADE");
  });
  afterAll(closeDatabase);

  it("keeps one staged set per turn and its token when the delivery is replayed", async () => {
    const first = await stageTurn("turn_1", "A".repeat(22), TARGET, "Берём?");
    const replayed = await stageTurn("turn_1", "B".repeat(22), TARGET, "Берём пиццу?");

    expect(replayed).toMatchObject({ buttons: ROWS, id: first.id, messageText: "Берём пиццу?", token: "A".repeat(22) });
    expect((await database().query("SELECT message_format FROM telegram_reply_button_sets")).rows).toEqual([
      { message_format: "rich" },
    ]);
  });

  it("activates a turn's staged buttons under its last message", async () => {
    await stageTurn("turn_1");

    await replyButtonRepository.activateForTurn("turn_1", "50", []);
    await replyButtonRepository.activateForTurn("turn_1", "52", []);
    await replyButtonRepository.activateForTurn("turn_unrelated", "51", []);

    expect((await database().query("SELECT status, telegram_message_id::text FROM telegram_reply_button_sets")).rows)
      .toEqual([{ status: "active", telegram_message_id: "50" }]);
  });

  it("keeps the files of the message its buttons went out under, for the caption's edit", async () => {
    await stageTurn("turn_1");
    const media = [{ fileId: "photo-file", id: "f0", kind: "photo" as const }];

    await replyButtonRepository.activateForTurn("turn_1", "50", media);
    // A replayed delivery knows only the stored receipt, not the files: what is kept stays.
    await replyButtonRepository.activateForTurn("turn_1", "50", []);

    await expect(pressOf()).resolves.toMatchObject({ set: { messageMedia: media }, status: "claimed" });
  });

  it("keeps the words a message went out with in place of the staged ones (#476)", async () => {
    const set = await stageTurn("turn_1", TOKEN, TARGET, "Рецепт\n\n![](tg://photo?id=f0)");
    const delivered = "Рецепт\n\n⚠️ Не удалось приложить «обложка.jpg»: Telegram не принял файл (AGENT_ANSWER_FILE_REFUSED)";

    await replyButtonRepository.replaceMessageText(set.id, delivered);
    await replyButtonRepository.activateForTurn("turn_1", "50", []);

    await expect(pressOf()).resolves.toMatchObject({ set: { messageMedia: [], messageText: delivered }, status: "claimed" });
  });

  it("reads a message without files as one with none", async () => {
    await delivered("turn_1", "50");

    await expect(pressOf()).resolves.toMatchObject({ set: { messageMedia: [] }, status: "claimed" });
  });

  it("discards only buttons that never went out", async () => {
    const refused = await stageTurn("turn_1", "A".repeat(22));
    const offered = await delivered("turn_2", "51", "B".repeat(22));

    await replyButtonRepository.discard(refused.id);
    await replyButtonRepository.discard(offered.id);

    expect((await database().query("SELECT id FROM telegram_reply_button_sets")).rows).toEqual([{ id: offered.id }]);
  });

  it("claims a press once and finds the same claim for the same callback", async () => {
    await delivered("turn_1", "50");

    const first = await pressOf();
    const replay = await pressOf();
    const second = await pressOf({ callbackQueryId: "cb-2", index: 1 });

    expect(first).toMatchObject({ set: { selectedIndex: 0, telegramMessageId: "50" }, status: "claimed" });
    expect(replay).toMatchObject({ set: { selectedIndex: 0 }, status: "replayed" });
    expect(second).toMatchObject({ decided: { selectedIndex: 0, status: "selected" }, status: "expired" });
  });

  it("refuses anyone but the addressee without consuming the buttons", async () => {
    await delivered("turn_1", "50");

    await expect(pressOf({ pressedByTelegramUserId: "202" })).resolves.toEqual({ status: "forbidden" });
    await expect(pressOf()).resolves.toMatchObject({ status: "claimed" });
  });

  it("refuses a press from another chat, another message or a button out of range", async () => {
    await delivered("turn_1", "50");

    await expect(pressOf({ telegramChatId: "999" })).resolves.toEqual({ status: "expired" });
    await expect(pressOf({ telegramMessageId: "51" })).resolves.toEqual({ status: "expired" });
    await expect(pressOf({ index: 5 })).resolves.toEqual({ status: "expired" });
  });

  it("accepts a press on a message whose number was not saved yet and binds it", async () => {
    const set = await stageTurn("turn_1");

    await expect(pressOf()).resolves.toMatchObject({ set: { telegramMessageId: "50" }, status: "claimed" });
    await replyButtonRepository.activate(set.id, "50", []);
    expect((await database().query("SELECT status FROM telegram_reply_button_sets")).rows).toEqual([{ status: "selected" }]);
  });

  it("leaves the buttons of another topic of a private chat (#644)", async () => {
    const inTopic = await stageTurn("turn_1", "A".repeat(22), { ...TARGET, messageThreadId: "700" } as typeof TARGET);
    await replyButtonRepository.activate(inTopic.id, "50", []);
    const common = await delivered("turn_2", "51", "B".repeat(22));
    const wrote = (messageThreadId: string | null) => ({ addresseeTelegramUserId: "101", afterUpdateId: "9000", messageThreadId, telegramChatId: "101", writtenAt: new Date(Date.now() + 1_000) });

    expect((await replyButtonRepository.dismissForAddressee(wrote(null))).map((set) => set.id)).toEqual([common.id]);
    expect(await replyButtonRepository.hasActiveForAddressee(wrote(null))).toBe(false);
    expect(await replyButtonRepository.hasActiveForAddressee(wrote("700"))).toBe(true);
    expect((await replyButtonRepository.dismissForAddressee(wrote("700"))).map((set) => set.id)).toEqual([inTopic.id]);
  });

  it("dismisses only the addressee's buttons offered before their message", async () => {
    const before = await delivered("turn_1", "50", "A".repeat(22));
    const other = await stageTurn("turn_2", "B".repeat(22), { ...TARGET, addresseeTelegramUserId: "202" });
    await replyButtonRepository.activate(other.id, "51", []);
    const writtenAt = new Date(Date.now() + 1_000);
    const after = await stageTurn("turn_3", "C".repeat(22), TARGET, "Ещё?");
    await database().query("UPDATE telegram_reply_button_sets SET status = 'active', telegram_message_id = 52, activated_at = $2 WHERE id = $1",
      [after.id, new Date(writtenAt.getTime() + 1_000)]);

    const dismissed = await replyButtonRepository.dismissForAddressee({
      messageThreadId: null,
      addresseeTelegramUserId: "101", afterUpdateId: "9000", telegramChatId: "101", writtenAt,
    });

    expect(dismissed.map((set) => set.id)).toEqual([before.id]);
    expect(dismissed[0]).toMatchObject({ messageText: "Берём?", telegramMessageId: "50" });
    const statuses = (await database().query<{ id: string; status: string }>("SELECT id, status FROM telegram_reply_button_sets")).rows;
    expect(Object.fromEntries(statuses.map((row) => [row.id, row.status]))).toEqual({
      [before.id]: "dismissed", [other.id]: "active", [after.id]: "active",
    });
  });

  it("keeps a scenario's read button when the person writes something else (#480)", async () => {
    const read = await replyButtonRepository.stageForTurn({
      ...TARGET, agentSessionId: "wrun_1", agentTurnId: "turn_read",
      buttons: [[{ color: "green", skipScheduleId: "0f398fc5-e589-4e66-bf52-8db8aa3f7251", text: "✅ Задачи на день услышаны" }]],
      messageText: "Задачи на сегодня", token: "R".repeat(22),
    });
    await replyButtonRepository.activate(read.id, "60", []);
    const plain = await delivered("turn_plain", "61", "P".repeat(22));

    const dismissed = await replyButtonRepository.dismissForAddressee({
      messageThreadId: null,
      addresseeTelegramUserId: "101", afterUpdateId: "9000", telegramChatId: "101", writtenAt: new Date(Date.now() + 1_000),
    });

    expect(dismissed.map((set) => set.id)).toEqual([plain.id]);
  });

  it("keeps an offered reminder when the person writes something else, and remembers it with its outcome (#636)", async () => {
    const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Предложения') RETURNING id");
    const user = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id");
    const [familyId, userId] = [family.rows[0]!.id, user.rows[0]!.id];
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')", [familyId, userId]);
    const facts = { familyId, now: new Date(), telegramChatId: "101", telegramUserId: "101", userId };
    await expect(reminderOfferContextRepository.load(facts)).resolves.toBeNull();
    await database().query("INSERT INTO user_notification_settings (user_id, timezone, timezone_source, timezone_set_at) VALUES ($1, 'Asia/Omsk', 'person', now())", [userId]);
    await expect(reminderOfferContextRepository.timezoneOf("101")).resolves.toBe("Asia/Omsk");
    await database().query(
      `INSERT INTO reminders (family_id, owner_user_id, author_user_id, scope, content, timezone, telegram_chat_id,
         recurrence_anchor_local, due_at, available_at)
       VALUES ($1, $2, $2, 'personal', 'Оплатить интернет', 'Asia/Omsk', '101', now(), '2099-01-02T04:00:00Z', '2099-01-02T04:00:00Z')`,
      [familyId, userId]);
    // Ten daily reminders due earlier must not hide the one-time matter.
    await database().query(
      `INSERT INTO reminders (family_id, owner_user_id, author_user_id, scope, content, timezone, telegram_chat_id,
         recurrence_anchor_local, recurrence_unit, recurrence_interval, due_at, available_at)
       SELECT $1, $2, $2, 'personal', 'Витамины ' || n, 'Asia/Omsk', '101', now(), 'daily', 1, '2099-01-01T04:00:00Z', '2099-01-01T04:00:00Z'
         FROM generate_series(1, 10) AS n`,
      [familyId, userId]);
    const offer = async (turn: string, message: string, token: string, about: string) => {
      const set = await replyButtonRepository.stageForTurn({
        ...TARGET, agentSessionId: "wrun_1", agentTurnId: turn, messageText: "Полис до 30 декабря", token,
        buttons: [[{ remind: { about, at: "2099-12-28T10:00", timezone: "Asia/Omsk" }, text: "⏰ Напомнить 28 декабря в 10:00" }]],
      });
      await replyButtonRepository.activate(set.id, message, []);
    };
    await offer("turn_offer", "62", "O".repeat(22), "Продлить полис");
    await offer("turn_taken", "63", "Q".repeat(22), "Оплатить школу");
    await pressOf({ telegramMessageId: "63", token: "Q".repeat(22) });

    await expect(replyButtonRepository.hasActiveForAddressee({ messageThreadId: null, addresseeTelegramUserId: "101", telegramChatId: "101" })).resolves.toBe(false);
    await expect(replyButtonRepository.dismissForAddressee({
      messageThreadId: null,
      addresseeTelegramUserId: "101", afterUpdateId: "9000", telegramChatId: "101", writtenAt: new Date(Date.now() + 1_000),
    })).resolves.toEqual([]);

    const known = await reminderOfferContextRepository.load(facts);
    expect(known).toMatchObject({ moreReminders: true, timezone: "Asia/Omsk" });
    expect(known!.reminders).toHaveLength(10);
    expect(known!.reminders[0]).toEqual({ content: "Оплатить интернет", dueAt: new Date("2099-01-02T04:00:00Z") });
    expect(known!.offers.map(({ about, at, tapped }) => ({ about, at, tapped }))).toEqual([
      { about: "Оплатить школу", at: "2099-12-28T10:00", tapped: true },
      { about: "Продлить полис", at: "2099-12-28T10:00", tapped: false },
    ]);
    // The refusal holds while the offered time is ahead, however long ago the button went out; then it is forgotten.
    await database().query("UPDATE telegram_reply_button_sets SET created_at = now() - interval '60 days' WHERE agent_turn_id = 'turn_offer'");
    expect((await reminderOfferContextRepository.load(facts))!.offers).toHaveLength(2);
    const later = { ...facts, now: new Date("2100-01-01T00:00:00Z") };
    await expect(reminderOfferContextRepository.load(later)).resolves.toMatchObject({ offers: [] });
    // A guest whose reminders the owner turned off is offered none.
    const host = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Хозяин') RETURNING id");
    await database().query(
      "INSERT INTO guest_accounts (user_id, host_family_id, guest_family_id, disabled_tools, status) VALUES ($1, $2, $3, $4, 'active')",
      [userId, host.rows[0]!.id, familyId, ["web_search"]]);
    await expect(reminderOfferContextRepository.load(facts)).resolves.not.toBeNull();
    await database().query("UPDATE guest_accounts SET disabled_tools = ARRAY['manage_reminder']");
    await expect(reminderOfferContextRepository.load(facts)).resolves.toBeNull();
    await database().query("DELETE FROM guest_accounts");
    // Another person's offers are never seen.
    expect((await reminderOfferContextRepository.load({ ...facts, telegramUserId: "202" }))!.offers).toEqual([]);
  });

  it("keeps a widget card's buttons apart from the turn that sent it (#480)", async () => {
    const widget = await replyButtonRepository.stageForWidget({
      ...TARGET, buttons: ROWS, caption: "Задачи на сегодня: 4", token: "W".repeat(22),
    });
    await stageTurn("turn_1", "T".repeat(22));

    await replyButtonRepository.activate(widget.id, "70", []);
    await replyButtonRepository.activateForTurn("turn_1", "71", []);

    const rows = (await database().query<{ id: string; message_format: string; origin: string; telegram_message_id: string }>(
      "SELECT id, origin, message_format, telegram_message_id::text FROM telegram_reply_button_sets ORDER BY telegram_message_id",
    )).rows;
    expect(rows).toEqual([
      { id: widget.id, message_format: "widget", origin: "widget", telegram_message_id: "70" },
      { id: expect.any(String), message_format: "rich", origin: "turn", telegram_message_id: "71" },
    ]);
    const claimed = await replyButtonRepository.claimPress({
      callbackQueryId: "cb-w", index: 0, pressedByTelegramUserId: "101", telegramChatId: "101", telegramMessageId: "70", token: "W".repeat(22),
    });
    expect(claimed).toMatchObject({ set: { activatedAt: expect.any(Date), messageFormat: "widget", messageText: "Задачи на сегодня: 4" }, status: "claimed" });
  });

  it("leaves buttons whose earlier tap still waits to be decided", async () => {
    const tapped = await delivered("turn_1", "50", "A".repeat(22));
    const untouched = await delivered("turn_2", "51", "B".repeat(22));
    const queue = await database().query<{ id: string }>(
      "INSERT INTO telegram_ingress_queues (current_continuation_key) VALUES ('101::') RETURNING id");
    await database().query(
      `INSERT INTO telegram_ingress_updates (update_id, queue_id, ingress_continuation_key, payload, status)
       VALUES (8999, $1, '101::', $2::jsonb, 'pending'), (9001, $1, '101::', $3::jsonb, 'pending')`,
      [queue.rows[0]!.id, JSON.stringify({ callback_query: { data: `rb:${"A".repeat(22)}:0`, from: { id: 101 } }, update_id: 8999 }),
        JSON.stringify({ callback_query: { data: `rb:${"B".repeat(22)}:0`, from: { id: 101 } }, update_id: 9001 })],
    );

    const dismissed = await replyButtonRepository.dismissForAddressee({
      messageThreadId: null,
      addresseeTelegramUserId: "101", afterUpdateId: "9000", telegramChatId: "101", writtenAt: new Date(Date.now() + 1_000),
    });

    // The tap on B came after the message, so B goes; the tap on A came first and keeps A.
    expect(dismissed.map((set) => set.id)).toEqual([untouched.id]);
    await expect(pressOf({ telegramMessageId: "50", token: tapped.token })).resolves.toMatchObject({ status: "claimed" });
  });

  it("does not let another member's earlier tap keep the addressee's buttons", async () => {
    const offered = await delivered("turn_1", "50", "A".repeat(22));
    const queue = await database().query<{ id: string }>(
      "INSERT INTO telegram_ingress_queues (current_continuation_key) VALUES ('101::') RETURNING id");
    await database().query(
      `INSERT INTO telegram_ingress_updates (update_id, queue_id, ingress_continuation_key, payload, status)
       VALUES (8999, $1, '101::', $2::jsonb, 'pending')`,
      [queue.rows[0]!.id, JSON.stringify({ callback_query: { data: `rb:${"A".repeat(22)}:0`, from: { id: 202 } }, update_id: 8999 })],
    );
    await expect(replyButtonRepository.hasActiveForAddressee({ messageThreadId: null, addresseeTelegramUserId: "101", telegramChatId: "101" }))
      .resolves.toBe(true);

    const dismissed = await replyButtonRepository.dismissForAddressee({
      messageThreadId: null,
      addresseeTelegramUserId: "101", afterUpdateId: "9000", telegramChatId: "101", writtenAt: new Date(Date.now() + 1_000),
    });

    expect(dismissed.map((set) => set.id)).toEqual([offered.id]);
    await expect(replyButtonRepository.hasActiveForAddressee({ messageThreadId: null, addresseeTelegramUserId: "101", telegramChatId: "101" }))
      .resolves.toBe(false);
  });

  it("treats a reply route as open only into a live conversation that waits for no approval", async () => {
    const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Маршруты') RETURNING id");
    const user = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id");
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
      [family.rows[0]!.id, user.rows[0]!.id]);
    const session = await sessionRepository.prepareTurn({
      baseContinuationToken: "101::", familyId: family.rows[0]!.id, groupId: null, kind: "canonical", now: new Date(),
      scope: "personal", telegramForumTopicId: null, userId: user.rows[0]!.id,
    });
    await sessionRepository.registerRouteAlias(session.id, "101::50");

    await expect(replyButtonRepository.replyRouteIsOpen("101::50")).resolves.toBe(true);
    await expect(replyButtonRepository.replyRouteIsOpen("101::51")).resolves.toBe(false);
    await sessionRepository.parkSession({
      applicationSessionId: session.id, pendingRequestId: "approval-1", requesterTelegramUserId: "101",
      requesterUserId: user.rows[0]!.id,
    });
    await expect(replyButtonRepository.replyRouteIsOpen("101::50")).resolves.toBe(false);
  });

  it("stages a reminder's buttons with its text and keeps the files of its message", async () => {
    const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Кнопки') RETURNING id");
    const user = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ('101', 'Владелец') RETURNING id");
    const reminder = await database().query<{ id: string }>(
      `INSERT INTO reminders (family_id, owner_user_id, author_user_id, scope, content, timezone, telegram_chat_id,
         recurrence_anchor_local, due_at, available_at)
       VALUES ($1, $2, $2, 'personal', 'Оплатить интернет', 'Europe/Moscow', '101', now(), now(), now()) RETURNING id`,
      [family.rows[0]!.id, user.rows[0]!.id]);

    const set = await replyButtonRepository.stageForReminder({
      ...TARGET, buttons: ROWS, messageText: "**⏰ Напоминание:**\n\n<p>Оплатить интернет</p>",
      reminderId: reminder.rows[0]!.id, token: TOKEN,
    });
    const media = [{ fileId: "photo-file", id: "f0", kind: "photo" as const }];
    await replyButtonRepository.activate(set.id, "70", media);

    expect(set).toMatchObject({ messageText: "**⏰ Напоминание:**\n\n<p>Оплатить интернет</p>", status: "staged" });
    await expect(pressOf({ telegramMessageId: "70" }))
      .resolves.toMatchObject({ set: { messageMedia: media }, status: "claimed" });
  });
});
