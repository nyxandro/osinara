/**
 * Groups the bot was added to and that wait for the owner to connect them, against PostgreSQL.
 *
 * Constructs covered:
 * - The owner or a member of the family adding the bot keeps the group waiting in that family, once per event;
 *   older or repeated news changes nothing.
 * - A stranger adding the bot keeps nothing.
 * - The bot leaving forgets the group; a connected group is no longer listed as waiting.
 */
import { afterAll, beforeEach, describe, expect, it } from "vitest";

import { closeDatabase, database } from "../database.js";
import { groupCandidateRepository } from "./group-candidates.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
const url = process.env.DATABASE_URL;
if (enabled && (!url || !new URL(url).pathname.endsWith("_test"))) {
  throw new Error("AGENT_TEST_DATABASE_UNSAFE: Для integration-тестов нужна отдельная БД *_test");
}
const describeWithDatabase = enabled ? describe : describe.skip;

const AT = new Date("2026-12-08T13:00:00.000Z");

async function fixture() {
  const family = await database().query<{ id: string }>("INSERT INTO families (name) VALUES ('Ожидание') RETURNING id");
  const familyId = family.rows[0]!.id;
  const users = await database().query<{ id: string; telegram_user_id: string }>(
    `INSERT INTO users (telegram_user_id, display_name)
     VALUES ('candidate-owner', 'Владелец'), ('candidate-member', 'Мария')
     RETURNING id, telegram_user_id`,
  );
  const id = (telegramUserId: string) => users.rows.find((row) => row.telegram_user_id === telegramUserId)!.id;
  await database().query(
    "INSERT INTO family_memberships (family_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member')",
    [familyId, id("candidate-owner"), id("candidate-member")],
  );
  return { familyId };
}

function added(telegramChatId: string, actorTelegramUserId: string, changedAt = AT) {
  return { actorTelegramUserId, changedAt, chatType: "supergroup" as const, telegramChatId, title: `Группа ${telegramChatId}` };
}

describeWithDatabase("groups waiting for the owner", () => {
  beforeEach(async () => {
    await database().query("TRUNCATE telegram_group_candidates, telegram_groups, family_memberships, users, families CASCADE");
  });
  afterAll(closeDatabase);

  it("keeps a group the family added, once, and names who added it unless it was the owner", async () => {
    const { familyId } = await fixture();

    expect(await groupCandidateRepository.recordAdded(added("-2001", "candidate-owner")))
      .toEqual({ addedBy: null, familyId, status: "waiting", title: "Группа -2001" });
    expect(await groupCandidateRepository.recordAdded(added("-2001", "candidate-owner"))).toEqual({ status: "unchanged" });
    expect(await groupCandidateRepository.recordAdded(added("-2001", "candidate-owner", new Date(AT.getTime() - 1_000))))
      .toEqual({ status: "unchanged" });
    const later = new Date(AT.getTime() + 1_000);
    expect(await groupCandidateRepository.recordAdded(added("-2002", "candidate-member", later)))
      .toEqual({ addedBy: "Мария", familyId, status: "waiting", title: "Группа -2002" });

    expect(await groupCandidateRepository.listWaiting(familyId)).toEqual([
      { addedAt: later, addedBy: "Мария", telegramChatId: "-2002", telegramChatType: "supergroup", title: "Группа -2002" },
      { addedAt: AT, addedBy: "Владелец", telegramChatId: "-2001", telegramChatType: "supergroup", title: "Группа -2001" },
    ]);
  });

  it("keeps nothing a stranger added", async () => {
    const { familyId } = await fixture();

    expect(await groupCandidateRepository.recordAdded(added("-2003", "stranger"))).toEqual({ status: "unknown_adder" });
    expect(await groupCandidateRepository.listWaiting(familyId)).toEqual([]);
  });

  it("forgets a group the bot left, and lists no group that is connected", async () => {
    const { familyId } = await fixture();
    await groupCandidateRepository.recordAdded(added("-2001", "candidate-owner"));
    await groupCandidateRepository.recordAdded(added("-2002", "candidate-owner"));

    await groupCandidateRepository.forget({ changedAt: new Date(AT.getTime() - 1_000), telegramChatId: "-2001" });
    await groupCandidateRepository.forget({ changedAt: new Date(AT.getTime() + 1_000), telegramChatId: "-2002" });
    await database().query(
      `INSERT INTO telegram_groups (family_id, telegram_chat_id, title, type, message_mode, tool_allowlist, skill_allowlist, telegram_chat_type)
       VALUES ($1, '-2001', 'Группа -2001', 'external', 'all', '{}', '{}', 'supergroup')`,
      [familyId],
    );

    expect(await groupCandidateRepository.listWaiting(familyId)).toEqual([]);
    const kept = await database().query("SELECT telegram_chat_id FROM telegram_group_candidates");
    expect(kept.rows).toEqual([{ telegram_chat_id: "-2001" }]);
  });
});
