/**
 * The connector window's live lookups of groups and names (#597).
 *
 * Constructs covered:
 * - `familyGroup` finds a group by its Telegram chat id only within the family, connected or not.
 * - `activeGroup` gives the group's current title and nothing for a disconnected group.
 * - `callerNames` gives the author the journal recorded for the turn's own message and the group's current
 *   title; a turn without such a message has no author, and a private chat has neither.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { callerNames } from "./connector-caller-names.js";
import { closeDatabase, database } from "./database.js";
import { activeGroup, familyGroup } from "./live-access-checks.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

async function family(name: string): Promise<string> {
  const result = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ($1) RETURNING id", [name]);
  return result.rows[0]!.id;
}

async function externalGroup(familyId: string, chatId: string, title: string): Promise<string> {
  const result = await database().query<{ id: string }>(
    `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist)
     VALUES ($1, $2, $3, 'external', 'addressed_only', '{}') RETURNING id`,
    [familyId, chatId, title],
  );
  return result.rows[0]!.id;
}

async function message(groupId: string, displayName: string, username: string | null): Promise<string> {
  const result = await database().query<{ id: string }>(
    `INSERT INTO telegram_group_messages
       (group_id, sequence_id, actor_kind, actor_id, telegram_message_id, telegram_user_id, sender_display_name,
        sender_username, sender_is_bot, message_kind, content_text, sent_at)
     VALUES ($1, 1, 'user', 'telegram:501', 501, '501', $2, $3, false, 'text', 'закинь итоги в Битрикс', now())
     RETURNING id`,
    [groupId, displayName, username],
  );
  return result.rows[0]!.id;
}

function turn(attributes: Record<string, string>) {
  return { session: { auth: { current: { attributes, authenticator: "telegram", principalId: "group", principalType: "service" }, initiator: null } } } as never;
}

describeWithDatabase("connector window lookups", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_group_messages, telegram_groups, families CASCADE");
  });
  afterAll(async () => closeDatabase());

  it("finds a family's group by its chat id, connected or not, and never another family's", async () => {
    const own = await family("Своя");
    const other = await family("Чужая");
    const groupId = await externalGroup(own, "-100701", "Альфа — клиент");
    await externalGroup(other, "-100702", "Чужая группа");

    await expect(familyGroup(own, "-100701")).resolves.toEqual({
      connected: true, groupId, telegramChatId: "-100701", title: "Альфа — клиент", type: "external",
    });
    await expect(familyGroup(own, "-100702")).resolves.toBeNull();

    await database().query("UPDATE telegram_groups SET disconnected_at = now() WHERE id = $1", [groupId]);
    await expect(familyGroup(own, "-100701")).resolves.toMatchObject({ connected: false, groupId });
    await expect(activeGroup(groupId)).resolves.toBeNull();
  });

  it("gives an active group with its current title", async () => {
    const own = await family("Своя");
    const groupId = await externalGroup(own, "-100703", "Старое название");
    await database().query("UPDATE telegram_groups SET title = 'Новое название' WHERE id = $1", [groupId]);
    await expect(activeGroup(groupId)).resolves.toEqual({
      familyId: own, telegramChatId: "-100703", title: "Новое название", type: "external",
    });
  });

  it("names the author of the turn's own message and the group's current title", async () => {
    const own = await family("Своя");
    const groupId = await externalGroup(own, "-100704", "Альфа — подрядчики");
    const entryId = await message(groupId, "Иван Петров", "ivan");

    await expect(callerNames(turn({ groupId, telegramTimelineEntryId: entryId }))).resolves.toEqual({
      author: { displayName: "Иван Петров", username: "ivan" }, groupTitle: "Альфа — подрядчики",
    });
    await database().query("UPDATE telegram_groups SET title = 'Альфа — подряд' WHERE id = $1", [groupId]);
    await expect(callerNames(turn({ groupId, telegramTimelineEntryId: entryId }))).resolves.toMatchObject({
      groupTitle: "Альфа — подряд",
    });
  });

  it("gives a scenario turn no author and a private chat neither name", async () => {
    const own = await family("Своя");
    const groupId = await externalGroup(own, "-100705", "Альфа — клиент");
    const otherGroup = await externalGroup(own, "-100706", "Бета");
    const foreignEntry = await message(otherGroup, "Чужой автор", null);

    await expect(callerNames(turn({ groupId, scheduledRunId: "run" }))).resolves.toEqual({ author: null, groupTitle: "Альфа — клиент" });
    // An entry of another group never names the author of this one.
    await expect(callerNames(turn({ groupId, telegramTimelineEntryId: foreignEntry }))).resolves.toEqual({
      author: null, groupTitle: "Альфа — клиент",
    });
    await expect(callerNames(turn({ telegramChatType: "private" }))).resolves.toEqual({ author: null, groupTitle: null });
  });
});
