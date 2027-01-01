/**
 * A new person from the link to the first question, over the whole application (#660).
 *
 * Constructs covered:
 * - A guest who opens the link gets one welcome with first tasks; the same link handled again sends no second one.
 * - The first answer comes alone and the model is told to add nothing; the second may be followed by one question, sent
 *   as a message of its own; the next in the same conversation may not.
 * - The button under the question is still there after the person writes something else.
 * - A person who has known the agent for long gets neither the block nor the tool.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { database } from "../lib/database.js";
import { familyRepository } from "../lib/family-repository.js";
import { createE2eTables, dropE2eTables, E2E_TABLES } from "./e2e-tables.js";
import {
  CHATS, message, modelCalls, postUpdate, seedFamily, startAgent, stopAgent, waitForIngress, type RunningAgent,
} from "./e2e-harness.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION_TESTS === "true";
if (enabled && !new URL(process.env.DATABASE_URL!).pathname.endsWith("_test")) throw new Error("AGENT_TEST_DATABASE_UNSAFE");

const UPDATE_BASE = 940_000_000;
const GUEST = 903;
const NOTHING_NOW = "Add no question about them and no tip in this turn.";
// The opening of the block, whatever it allows; the core instructions only name its tag.
const BLOCK_OPENING = "This person is new here, and you two are getting acquainted";

let agent: RunningAgent;
let family: Awaited<ReturnType<typeof seedFamily>>;
let messageId = 0;

async function write(chatId: number, text: string): Promise<void> {
  messageId += 1;
  await postUpdate(agent, { message: message({ chatId, fromId: chatId, messageId, text }), update_id: UPDATE_BASE + messageId });
  await waitForIngress(UPDATE_BASE + messageId);
}

/** What Telegram was asked to send to the chat, whole, in order. */
async function sentTo(chatId: number): Promise<string[]> {
  return (await database().query<{ body: string }>(
    `SELECT body::text AS body FROM ${E2E_TABLES.telegramCalls}
      WHERE method IN ('sendMessage', 'sendRichMessage') AND body ->> 'chat_id' = $1 ORDER BY id`, [String(chatId)],
  )).rows.map((row) => row.body);
}

const steps = async () => (await database().query<{ topic: string }>("SELECT topic FROM acquaintance_steps")).rows.map((row) => row.topic);

(enabled ? describe : describe.skip)("Getting acquainted end-to-end", () => {
  beforeAll(async () => {
    await database().query("TRUNCATE users, families, operational_incidents CASCADE");
    await createE2eTables(database());
    family = await seedFamily();
    agent = await startAgent();
  }, 90_000);
  afterAll(async () => {
    if (agent !== undefined) await stopAgent(agent);
    await dropE2eTables(database());
  });

  it("welcomes a guest once and asks one question after the second answer", async () => {
    const { code } = await familyRepository.createInvitation(family.familyId, family.ownerId, "e2e-guest", "guest");
    await write(GUEST, `/start ${code}`);
    const welcome = await sentTo(GUEST);
    expect(welcome).toHaveLength(1);
    expect(welcome[0]).toContain("Привет! Я Осинара.");
    expect(welcome[0]).toContain("Напомнить о деле");
    await write(GUEST, `/start ${code}`);
    expect((await sentTo(GUEST)).filter((body) => body.includes("Привет! Я Осинара."))).toHaveLength(1);

    await write(GUEST, "e2e-1-");
    const first = (await modelCalls("e2e-1-"))[0]!;
    expect(first.tools).toContain("getting_acquainted");
    expect(first.system).toContain(BLOCK_OPENING);
    expect(first.system).toContain(NOTHING_NOW);

    await write(GUEST, "e2e-2-q");
    expect((await sentTo(GUEST)).filter((body) => body.includes("reply-e2e-2-q") || body.includes("ask-e2e-2-q"))).toEqual([
      expect.not.stringContaining("ask-e2e-2-q"), expect.not.stringContaining("reply-e2e-2-q"),
    ]);
    expect(await steps()).toEqual(["city"]);

    await write(GUEST, "e2e-3-q");
    expect((await sentTo(GUEST)).some((body) => body.includes("reply-e2e-3-q"))).toBe(true);
    expect((await sentTo(GUEST)).some((body) => body.includes("ask-e2e-3-q"))).toBe(false);
    expect(await steps()).toEqual(["city"]);
    const offered = await database().query<{ status: string }>(
      "SELECT status FROM telegram_reply_button_sets WHERE origin = 'turn' AND telegram_chat_id = $1", [String(GUEST)],
    );
    expect(offered.rows).toEqual([{ status: "active" }]);
  }, 60_000);

  it("leaves a person who has known the agent for long as they were", async () => {
    await database().query("UPDATE users SET created_at = now() - interval '1 year' WHERE id = $1", [family.ownerId]);
    await database().query(
      `INSERT INTO telegram_group_messages
         (telegram_message_id, telegram_user_id, sender_display_name, sender_is_bot, message_kind, content_text, sent_at,
          sequence_id, actor_kind, actor_id, conversation_id)
       SELECT 1000 + day, $1, 'Human', false, 'text', 'раньше', now() - make_interval(days => 10 - day), day, 'user', $1, chat.id
         FROM generate_series(1, 6) AS day, application_conversations chat WHERE chat.owner_user_id = $2`,
      [String(CHATS.owner), family.ownerId],
    );
    await database().query("UPDATE application_conversations SET next_timeline_sequence = 7 WHERE owner_user_id = $1", [family.ownerId]);
    await write(CHATS.owner, "e2e-4-");
    for (const call of await modelCalls("e2e-4-")) {
      expect(call.tools).not.toContain("getting_acquainted");
      expect(call.system).not.toContain(BLOCK_OPENING);
    }
  }, 60_000);
});
