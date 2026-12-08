/**
 * Bitrix24 connector storage, PostgreSQL integration tests.
 *
 * Constructs covered:
 * - The webhook and the bot token are stored only sealed, bound to the connector's name.
 * - A new webhook of the same portal keeps the bot, its chats and links; another portal replaces them.
 * - A registration that brings another bot marks every chat as missing the bot; removal takes everything.
 * - A group has at most one link: a second one replaces the first; deleting the group removes it.
 * - The database refuses a link between a family's connection and another family's group.
 * - A link to the same chat keeps its last write, a link to another chat starts without one; a chat the bot is
 *   added to again is no longer missing it.
 * - Every change of a link is in the audit log, with the owner who made it.
 * - A write's outcome stays on the link; a refusal keeps the time of the last delivered write.
 * - A page of events stores its chats with the offset that confirms it, or nothing at all.
 */
import { randomBytes } from "node:crypto";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../../lib/database.js";
import { withConnectorLock, withTransaction } from "../host/database.js";
import { openConnectorSecret } from "../host/secrets.js";
import { bitrix24LinkRepository } from "./bitrix24-link-repository.js";
import { bitrix24Repository } from "./bitrix24-repository.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const KEY_VARIABLE = "INTEGRATION_TOKEN_ENCRYPTION_KEY";
const savedKey = process.env[KEY_VARIABLE];
const WEBHOOK_TOKEN = "webhooktokenvalue123";

async function family(suffix: string) {
  const created = await database().query<{ id: string }>(
    "INSERT INTO families (name) VALUES ($1) RETURNING id",
    [`Bitrix ${suffix}`],
  );
  const owner = await database().query<{ id: string }>(
    "INSERT INTO users (telegram_user_id, display_name) VALUES ($1, 'Владелец') RETURNING id",
    [`bitrix-owner-${suffix}`],
  );
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner')",
    [created.rows[0]!.id, owner.rows[0]!.id],
  );
  const group = await database().query<{ id: string }>(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, telegram_chat_type, title, type, message_mode)
     VALUES ($1, $2, 'supergroup', 'Клиент', 'external', 'all') RETURNING id`,
    [created.rows[0]!.id, `-100-bitrix-${suffix}`],
  );
  return { familyId: created.rows[0]!.id, groupId: group.rows[0]!.id, ownerId: owner.rows[0]!.id };
}

type Registration = Omit<Parameters<typeof bitrix24Repository.beginRegistration>[1], "webhookMessage">;

async function begin(input: Registration, webhookMessage = "100:1") {
  return await withConnectorLock("bitrix24", input.familyId, (tx) => bitrix24Repository.beginRegistration(tx, { ...input, webhookMessage }));
}

async function complete(connectionId: string, botId: number) {
  return await withConnectorLock("bitrix24", connectionId, (tx) => bitrix24Repository.completeRegistration(tx, { botId, connectionId }));
}

async function saveLink(input: Parameters<typeof bitrix24LinkRepository.saveLink>[1]) {
  return await withTransaction((tx) => bitrix24LinkRepository.saveLink(tx, input));
}

async function connected(suffix: string, portalHost = "example.bitrix24.ru") {
  const owner = await family(suffix);
  const { connection } = await begin({
    createdBy: owner.ownerId,
    familyId: owner.familyId,
    portalHost,
    webhookToken: WEBHOOK_TOKEN,
    webhookUserId: 1,
  });
  return { ...owner, connection };
}

describeWithDatabase("bitrix24 repository", () => {
  beforeAll(() => {
    process.env[KEY_VARIABLE] = randomBytes(32).toString("base64");
  });
  beforeEach(async () => {
    await database().query(
      `TRUNCATE bitrix24_links, bitrix24_chats, bitrix24_connections, telegram_groups,
       family_memberships, users, families CASCADE`,
    );
  });
  afterAll(async () => {
    if (savedKey === undefined) delete process.env[KEY_VARIABLE];
    else process.env[KEY_VARIABLE] = savedKey;
    await closeDatabase();
  });

  it("keeps the webhook and the bot token only sealed", async () => {
    const { connection } = await connected("sealed");

    const stored = await database().query<{ row: string }>("SELECT to_jsonb(c)::text AS row FROM bitrix24_connections c");
    const botToken = openConnectorSecret("bitrix24", connection.botToken);
    expect(stored.rows[0]!.row).not.toContain(WEBHOOK_TOKEN);
    expect(stored.rows[0]!.row).not.toContain(botToken);
    expect(openConnectorSecret("bitrix24", connection.webhookToken)).toBe(WEBHOOK_TOKEN);
    expect(botToken).toMatch(/^[0-9a-f]{40}$/u);
    expect(() => openConnectorSecret("google", connection.webhookToken)).toThrow();
    expect(connection).toMatchObject({ botCode: "osinara", botId: null, botType: "supervisor", status: "registering", webhookMessage: "100:1" });
  });

  it("keeps the bot, its chats and links when the same portal sends a new webhook", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("same");
    await complete(connection.id, 7);
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    await saveLink({ canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    const { connection: renewed, renewed: renewedFlag, replacedPortal } = await begin({
      createdBy: ownerId, familyId, portalHost: "example.bitrix24.ru", webhookToken: "secondwebhooktoken", webhookUserId: 5,
    }, "100:2");

    expect(replacedPortal).toBeNull();
    expect(renewedFlag).toBe(true);
    expect(renewed).toMatchObject({ botId: 7, id: connection.id, status: "registering", webhookMessage: "100:2", webhookUserId: 5 });
    expect(openConnectorSecret("bitrix24", renewed.botToken)).toBe(openConnectorSecret("bitrix24", connection.botToken));
    expect(openConnectorSecret("bitrix24", renewed.webhookToken)).toBe("secondwebhooktoken");
    await expect(bitrix24LinkRepository.linkOfGroup(groupId)).resolves.toMatchObject({ chatId: chat.id });
    await expect(complete(connection.id, 7))
      .resolves.toMatchObject({ chatsToReAdd: [], connection: { status: "active" } });
    await expect(database().query("SELECT 1 FROM bitrix24_chats WHERE bot_missing_since IS NULL")).resolves.toMatchObject({ rowCount: 1 });
  });

  it("marks every chat as missing the bot when the portal registers another bot", async () => {
    const { connection } = await connected("newbot");
    await complete(connection.id, 7);
    await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat34", title: "Склад" });
    await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });

    await expect(complete(connection.id, 8)).resolves.toMatchObject({ chatsToReAdd: ["Проект", "Склад"], connection: { botId: 8 } });
    await expect(database().query("SELECT 1 FROM bitrix24_chats WHERE bot_missing_since IS NULL")).resolves.toMatchObject({ rowCount: 0 });
    await expect(bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" }))
      .resolves.toMatchObject({ botMissingSince: null });
  });

  it("removes a connection with its chats and links, and marks a refused one", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("remove");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    await saveLink({ canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    await withConnectorLock("bitrix24", familyId, (tx) => bitrix24Repository.markRejected(tx, connection.id));
    await expect(bitrix24Repository.connection(familyId)).resolves.toMatchObject({ status: "rejected" });
    await withConnectorLock("bitrix24", familyId, (tx) => bitrix24Repository.remove(tx, connection.id));

    await expect(bitrix24Repository.connection(familyId)).resolves.toBeNull();
    await expect(bitrix24LinkRepository.linkOfGroup(groupId)).resolves.toBeNull();
    await expect(database().query("SELECT 1 FROM bitrix24_chats")).resolves.toMatchObject({ rowCount: 0 });
  });

  it("replaces the connection with its chats and links when another portal sends a webhook", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("other");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    await saveLink({ canRead: true, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    const { connection: replaced, replacedPortal } = await begin({
      createdBy: ownerId, familyId, portalHost: "other.bitrix24.ru", webhookToken: WEBHOOK_TOKEN, webhookUserId: 1,
    });

    expect(replacedPortal).toBe("example.bitrix24.ru");
    expect(replaced.id).not.toBe(connection.id);
    expect(replaced).toMatchObject({ botId: null, portalHost: "other.bitrix24.ru", status: "registering" });
    expect(openConnectorSecret("bitrix24", replaced.botToken)).not.toBe(openConnectorSecret("bitrix24", connection.botToken));
    await expect(bitrix24LinkRepository.linkOfGroup(groupId)).resolves.toBeNull();
    await expect(database().query("SELECT 1 FROM bitrix24_chats")).resolves.toMatchObject({ rowCount: 0 });
    await expect(bitrix24Repository.connection(familyId)).resolves.toMatchObject({ id: replaced.id });
  });

  it("replaces a group's link with its second one", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("relink");
    const first = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Первый" });
    const second = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat34", title: "Второй" });
    const link = { connectionId: connection.id, createdBy: ownerId, familyId, groupId };

    await saveLink({ ...link, canRead: false, canWrite: true, chatId: first.id });
    await database().query("UPDATE bitrix24_links SET last_write_at = now(), last_write_error_code = 'AGENT_BITRIX24_RATE_LIMITED'");
    await expect(saveLink({ ...link, canRead: true, canWrite: true, chatId: first.id }))
      .resolves.toMatchObject({ lastWriteAt: expect.any(Date), lastWriteErrorCode: "AGENT_BITRIX24_RATE_LIMITED" });
    await expect(saveLink({ ...link, canRead: true, canWrite: false, chatId: second.id }))
      .resolves.toMatchObject({ lastWriteAt: null, lastWriteErrorCode: null });

    await expect(bitrix24LinkRepository.linkOfGroup(groupId))
      .resolves.toMatchObject({ canRead: true, canWrite: false, chatId: second.id });
    await expect(database().query("SELECT 1 FROM bitrix24_links")).resolves.toMatchObject({ rowCount: 1 });
  });

  it("renames a chat the bot is already in instead of adding it twice", async () => {
    const { connection } = await connected("rename");
    const first = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Старое" });
    const again = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Новое" });

    expect(again).toMatchObject({ id: first.id, title: "Новое" });
  });

  it("removes the link with its Telegram group", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("delete");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    await saveLink({ canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    await database().query("DELETE FROM telegram_groups WHERE id = $1", [groupId]);

    await expect(bitrix24LinkRepository.linkOfGroup(groupId)).resolves.toBeNull();
  });

  it("stores a page of events with its offset, and nothing of a page that fails", async () => {
    const { connection, familyId } = await connected("events");
    await complete(connection.id, 7);
    await database().query(
      "INSERT INTO bitrix24_chats (connection_id, dialog_id, title, bot_missing_since, last_message_id) VALUES ($1, 'chat12', 'Старое', now(), 950)",
      [connection.id],
    );
    const polledAt = new Date("2026-12-08T10:00:00Z");

    await expect(bitrix24Repository.applyEvents(connection.id, {
      joined: [{ dialogId: "chat12", title: "Проект" }],
      messages: [{ dialogId: "chat12", lastMessageId: 900, title: "Проект" }, { dialogId: "chat34", lastMessageId: 5, title: "Склад" }],
      nextOffset: 41,
      polledAt,
    })).resolves.toBe(true);

    const chats = await database().query<{ bot_missing_since: Date | null; dialog_id: string; last_message_id: string; title: string }>(
      "SELECT dialog_id, title, bot_missing_since, last_message_id FROM bitrix24_chats ORDER BY dialog_id",
    );
    expect(chats.rows).toEqual([
      { bot_missing_since: null, dialog_id: "chat12", last_message_id: "950", title: "Проект" },
      { bot_missing_since: null, dialog_id: "chat34", last_message_id: "5", title: "Склад" },
    ]);
    await expect(bitrix24Repository.connection(familyId)).resolves.toMatchObject({ eventOffset: 41, lastPollAt: polledAt, lastPollErrorCode: null });

    await bitrix24Repository.recordPollFailure(connection.id, "AGENT_BITRIX24_PORTAL_UNAVAILABLE");
    await expect(bitrix24Repository.applyEvents(connection.id, {
      joined: [{ dialogId: "chat56", title: "Новый" }, { dialogId: "user5", title: "Не чат" }],
      messages: [],
      nextOffset: 90,
      polledAt,
    })).rejects.toMatchObject({ code: "23514" });
    await expect(bitrix24Repository.connection(familyId)).resolves.toMatchObject({
      eventOffset: 41, lastPollErrorCode: "AGENT_BITRIX24_PORTAL_UNAVAILABLE",
    });
    await expect(database().query("SELECT 1 FROM bitrix24_chats WHERE dialog_id = 'chat56'")).resolves.toMatchObject({ rowCount: 0 });

    await withConnectorLock("bitrix24", familyId, (tx) => bitrix24Repository.remove(tx, connection.id));
    await expect(bitrix24Repository.applyEvents(connection.id, { joined: [], messages: [], nextOffset: 99, polledAt })).resolves.toBe(false);
    await expect(bitrix24Repository.activeConnections()).resolves.toEqual([]);
  });

  it("refuses to link a family's chat with another family's group", async () => {
    const { connection, familyId, ownerId } = await connected("ours");
    const stranger = await family("theirs");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });

    await expect(saveLink({
      canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId: stranger.groupId,
    })).rejects.toMatchObject({ code: "23503" });
    await expect(saveLink({
      canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId: stranger.familyId, groupId: stranger.groupId,
    })).rejects.toMatchObject({ code: "23503" });
  });

  it("records every change of a link in the audit log, with the owner who made it", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("audit");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    const link = await saveLink({ canRead: true, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    await expect(withTransaction((tx) => bitrix24LinkRepository.setRights(tx, { actorUserId: ownerId, canRead: false, canWrite: true, groupId })))
      .resolves.toMatchObject({ canRead: false, canWrite: true });
    await expect(withTransaction((tx) => bitrix24LinkRepository.removeLink(tx, { actorUserId: ownerId, groupId })))
      .resolves.toMatchObject({ id: link.id });
    await expect(withTransaction((tx) => bitrix24LinkRepository.removeLink(tx, { actorUserId: ownerId, groupId }))).resolves.toBeNull();
    await expect(withTransaction((tx) => bitrix24LinkRepository.setRights(tx, { actorUserId: ownerId, canRead: false, canWrite: true, groupId })))
      .resolves.toBeNull();

    const events = await database().query<{ actor_user_id: string; event_type: string; metadata: Record<string, unknown>; subject_id: string }>(
      "SELECT actor_user_id, event_type, metadata, subject_id FROM audit_events WHERE family_id = $1 ORDER BY created_at, event_type",
      [familyId],
    );
    expect(events.rows.map((event) => event.event_type)).toEqual([
      "integration.group_linked", "integration.group_rights_changed", "integration.group_unlinked",
    ]);
    for (const event of events.rows) {
      expect(event).toMatchObject({ actor_user_id: ownerId, metadata: { groupId, provider: "bitrix24" }, subject_id: link.id });
    }
  });

  it("keeps the outcome of the last write and the bot's absence from a chat", async () => {
    const { connection, familyId, groupId, ownerId } = await connected("writes");
    const chat = await bitrix24LinkRepository.saveChat({ connectionId: connection.id, dialogId: "chat12", title: "Проект" });
    const link = await saveLink({ canRead: false, canWrite: true, chatId: chat.id, connectionId: connection.id, createdBy: ownerId, familyId, groupId });

    await bitrix24LinkRepository.recordWrite(link.id, { delivered: true, errorCode: null });
    const delivered = (await bitrix24LinkRepository.linkOfGroup(groupId))!;
    expect(delivered.lastWriteAt).toBeInstanceOf(Date);
    await bitrix24LinkRepository.recordWrite(link.id, { delivered: false, errorCode: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    await expect(bitrix24LinkRepository.linkOfGroup(groupId))
      .resolves.toMatchObject({ lastWriteAt: delivered.lastWriteAt, lastWriteErrorCode: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });

    await bitrix24LinkRepository.setBotMissing(chat.id, true);
    const missing = (await bitrix24LinkRepository.chatById(chat.id))!;
    expect(missing.botMissingSince).toBeInstanceOf(Date);
    await bitrix24LinkRepository.setBotMissing(chat.id, true);
    await expect(bitrix24LinkRepository.chatById(chat.id)).resolves.toMatchObject({ botMissingSince: missing.botMissingSince });
    await bitrix24LinkRepository.setBotMissing(chat.id, false);
    await expect(bitrix24LinkRepository.chatById(chat.id)).resolves.toMatchObject({ botMissingSince: null });
  });
});
