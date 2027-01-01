/**
 * The welcome over PostgreSQL (#660), with Telegram stubbed.
 *
 * Constructs covered:
 * - It is kept in the chat's history under its own kind, so the agent knows what was said.
 * - Its buttons stay on screen after the person writes something else, unlike ordinary answer buttons.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { createConnectorNotices } from "../proactive-deliveries/connector-notices.js";
import { proactiveDeliveryRepository } from "../proactive-deliveries/proactive-delivery-repository.js";
import { newReplyButtonToken } from "../reply-buttons/reply-button-contract.js";
import { replyButtonRepository } from "../reply-buttons/reply-button-repository.js";
import { acquaintanceRepository } from "./acquaintance-repository.js";
import { createWelcome } from "./welcome.js";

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
const CHAT = "700";

const notices = createConnectorNotices({
  buttons: {
    activate: (id, messageId) => replyButtonRepository.activate(id, messageId, []),
    discard: (id) => replyButtonRepository.discard(id),
    async stage(input) {
      const set = await replyButtonRepository.stageForReminder({ ...input, reminderId: null, token: newReplyButtonToken() });
      return { id: set.id, markdown: input.messageText };
    },
  },
  recordDelivery: (delivery) => proactiveDeliveryRepository.record(delivery),
  send: async () => ({ body: { result: { message_id: 501 } }, ok: true, status: 200 }),
});

describeWithDatabase("welcome in PostgreSQL", () => {
  beforeEach(async () => {
    await database().query(
      "TRUNCATE acquaintances, proactive_deliveries, telegram_reply_button_sets, family_memberships, users, families CASCADE",
    );
  });

  afterAll(async () => {
    await closeDatabase();
  });

  it("stays in the history and keeps its buttons after the person writes", async () => {
    const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Семья') RETURNING id");
    const user = await database().query<{ id: string }>(
      "INSERT INTO users (telegram_user_id, display_name) VALUES ($1, 'Анна') RETURNING id", [CHAT],
    );
    const familyId = family.rows[0]!.id;
    const userId = user.rows[0]!.id;
    await database().query("INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'member')", [familyId, userId]);
    const welcome = createWelcome({ deliver: notices.deliver, isGuest: async () => false, repository: acquaintanceRepository, voice: true });

    await expect(welcome({ familyId, role: "member", telegramUserId: CHAT, userId })).resolves.toBe("delivered");
    await expect(welcome({ familyId, role: "member", telegramUserId: CHAT, userId })).resolves.toBe("sent_before");
    // A claim without a confirmed message, as after a crash, is not taken for a delivered one.
    await database().query("UPDATE proactive_deliveries SET source_kind = 'reminder'");
    await expect(welcome({ familyId, role: "member", telegramUserId: CHAT, userId })).resolves.toBe("failed");
    await database().query("UPDATE proactive_deliveries SET source_kind = 'welcome'");

    const kept = await database().query("SELECT source_kind::text, telegram_message_id::text FROM proactive_deliveries");
    expect(kept.rows).toEqual([{ source_kind: "welcome", telegram_message_id: "501" }]);

    const dismissed = await replyButtonRepository.dismissForAddressee({
      addresseeTelegramUserId: CHAT, afterUpdateId: "1", messageThreadId: null, telegramChatId: CHAT, writtenAt: new Date(Date.now() + 60_000),
    });
    expect(dismissed).toEqual([]);
    const sets = await database().query<{ buttons: unknown; status: string }>("SELECT status, buttons FROM telegram_reply_button_sets");
    expect(sets.rows).toEqual([{ buttons: expect.arrayContaining([[{ stay: true, text: "⏰ Напомнить о деле" }]]), status: "active" }]);
  });
});
