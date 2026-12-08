/**
 * Telegram's news that the bot left, rejoined or joined a group: `my_chat_member` (#465).
 *
 * Exports:
 * - `BotMembershipDependencies`: the state change, the owner's chat, keys, sandboxes and Telegram.
 * - `createBotMembershipHandler`: handles one `my_chat_member` update.
 * - `handleBotMembershipUpdate`: the production handler the webhook calls.
 *
 * Key constructs:
 * - A group's administrator removing the bot disconnects a connected external group, as if the owner
 *   had: nothing is read, recorded or answered there, its reminders and schedules stand still, and the
 *   owner is told once. The bot added back only tells the owner; reconnection stays the owner's call.
 * - The state change is idempotent and ordered by the event's own time, so a redelivered or late event
 *   tells no one twice. It is recorded before Telegram gets its answer; keys, sandboxes and the owner's
 *   message follow in the background, and a failure there never undoes the change.
 * - The bot added to a group that is not connected keeps it waiting for the owner, who is told once and connects
 *   it in the private chat (`group-candidates.ts`). Only the bot coming into the chat counts: its rights changed
 *   later are news of the same membership. The bot leaving any group, connected or not, ends its waiting.
 * - Only groups count: in a private chat the same update means a person blocked the bot.
 */
import { isObject } from "../../runtime/json.js";
import { apiKeyPublisher } from "../api-keys/api-key-projection.js";
import { database } from "../database.js";
import { stopGroupSandboxes } from "../telegram-group-policy-repository.js";
import { syncPrivateQuestionCommands } from "../private-questions/private-question-commands.js";
import { groupConnectionRepository } from "./group-connection-repository.js";
import { groupCandidateRepository, type RecordWaitingGroupResult } from "./group-candidates.js";
import { botRejoinedNotice, botRemovedNotice, groupConnectionTelegram, groupWaitingNotice } from "./group-connection-telegram.js";

// Statuses in which the bot is in the chat; `restricted` counts only with `is_member`.
const MEMBER_STATUSES = new Set(["administrator", "creator", "member"]);

export interface BotMembershipDependencies {
  forgetWaitingGroup: typeof groupCandidateRepository.forget;
  ownerTelegramChatId(familyId: string): Promise<string>;
  publishApiKeys(): Promise<void>;
  recordBotMembership: typeof groupConnectionRepository.recordBotMembership;
  recordWaitingGroup(input: Parameters<typeof groupCandidateRepository.recordAdded>[0]): Promise<RecordWaitingGroupResult>;
  sendToOwner(ownerTelegramChatId: string, text: string): Promise<void>;
  stopSandboxes(groupId: string): Promise<void>;
  /** Brings the `/me` menu in line with the groups (#467); never rejects. */
  syncCommands(reason: string): Promise<void>;
}

interface BotMembershipEvent {
  /** Who changed the bot's membership, as Telegram says; absent when it names no one. */
  actorTelegramUserId: string | null;
  changedAt: Date;
  chatType: "group" | "supergroup";
  /** The bot came into the chat with this news rather than had its rights changed. */
  joined: boolean;
  member: boolean;
  telegramChatId: string;
  title: string | null;
}

function inChat(member: Record<string, unknown>): boolean {
  if (typeof member.status !== "string") return false;
  return MEMBER_STATUSES.has(member.status) || (member.status === "restricted" && member.is_member === true);
}

function parseEvent(update: unknown): BotMembershipEvent | null {
  if (!isObject(update) || !isObject(update.chat) || !isObject(update.new_chat_member) || !isObject(update.old_chat_member)) return null;
  const { chat, date, from, new_chat_member: member, old_chat_member: before } = update;
  if (chat.type !== "group" && chat.type !== "supergroup") return null;
  if (typeof chat.id !== "number" && typeof chat.id !== "string") return null;
  if (typeof date !== "number" || !Number.isFinite(date) || typeof member.status !== "string" || typeof before.status !== "string") return null;
  return {
    actorTelegramUserId: isObject(from) && (typeof from.id === "number" || typeof from.id === "string") ? String(from.id) : null,
    changedAt: new Date(date * 1000),
    chatType: chat.type,
    joined: inChat(member) && !inChat(before),
    member: inChat(member),
    telegramChatId: String(chat.id),
    title: typeof chat.title === "string" && chat.title.trim() !== "" ? chat.title.trim() : null,
  };
}

function logged(code: string, error: unknown, subject: Record<string, string>): void {
  console.error(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error), ...subject }));
}

export function createBotMembershipHandler(dependencies: BotMembershipDependencies) {
  const tellOwner = async (familyId: string, text: string, subject: Record<string, string>): Promise<void> => {
    try {
      await dependencies.sendToOwner(await dependencies.ownerTelegramChatId(familyId), text);
    } catch (error) {
      logged("AGENT_GROUP_CONNECTION_NOTICE_FAILED", error, subject);
    }
  };

  const keepWaiting = async (event: BotMembershipEvent, waitUntil: (work: Promise<unknown>) => void): Promise<void> => {
    // Without who added the bot and the chat's name there is no family to keep it in and nothing to call it.
    if (event.actorTelegramUserId === null || event.title === null) {
      await dependencies.forgetWaitingGroup({ changedAt: event.changedAt, telegramChatId: event.telegramChatId });
      console.info(JSON.stringify({ code: "AGENT_GROUP_WAITING_UNNAMED", telegramChatId: event.telegramChatId }));
      return;
    }
    const waiting = await dependencies.recordWaitingGroup({
      actorTelegramUserId: event.actorTelegramUserId,
      changedAt: event.changedAt,
      chatType: event.chatType,
      telegramChatId: event.telegramChatId,
      title: event.title,
    });
    if (waiting.status === "unknown_adder") {
      console.info(JSON.stringify({ code: "AGENT_GROUP_ADDED_BY_STRANGER", telegramChatId: event.telegramChatId }));
      return;
    }
    if (waiting.status === "unchanged") return;
    console.info(JSON.stringify({ code: "AGENT_GROUP_WAITING", familyId: waiting.familyId, telegramChatId: event.telegramChatId }));
    waitUntil(tellOwner(waiting.familyId, groupWaitingNotice(waiting.title, waiting.addedBy), { telegramChatId: event.telegramChatId }));
  };

  const afterRemoval = async (familyId: string, groupId: string, title: string): Promise<void> => {
    try {
      await dependencies.publishApiKeys();
    } catch (error) {
      logged("AGENT_API_KEY_PUBLISH_FAILED", error, { groupId });
    }
    try {
      await dependencies.stopSandboxes(groupId);
    } catch (error) {
      logged("AGENT_GROUP_SANDBOX_STOP_FAILED", error, { groupId });
    }
    await tellOwner(familyId, botRemovedNotice(title), { groupId });
  };

  return async function handleBotMembership(update: unknown, waitUntil: (work: Promise<unknown>) => void): Promise<void> {
    const event = parseEvent(update);
    if (event === null) return;
    // First, so a failure here is redelivered before the connected group's change, which tells the owner once.
    if (!event.member) await dependencies.forgetWaitingGroup({ changedAt: event.changedAt, telegramChatId: event.telegramChatId });
    const result = await dependencies.recordBotMembership({
      changedAt: event.changedAt,
      member: event.member,
      telegramChatId: event.telegramChatId,
    });
    if (result.change === "not_registered") {
      if (event.joined) await keepWaiting(event, waitUntil);
      return;
    }
    if (result.change === "none") return;
    console.info(JSON.stringify({ change: result.change, code: "AGENT_GROUP_BOT_MEMBERSHIP_CHANGED", groupId: result.groupId }));
    waitUntil(dependencies.syncCommands("bot_membership"));
    if (result.change === "rejoined_while_disconnected") {
      waitUntil(tellOwner(result.familyId, botRejoinedNotice(result.title), { groupId: result.groupId }));
      return;
    }
    console.info(JSON.stringify({ code: "AGENT_GROUP_DISCONNECTED", groupId: result.groupId, reason: "bot_removed" }));
    waitUntil(afterRemoval(result.familyId, result.groupId, result.title));
  };
}

async function ownerTelegramChatId(familyId: string): Promise<string> {
  const result = await database().query<{ telegram_user_id: string }>(
    `SELECT users.telegram_user_id FROM family_memberships AS membership
       JOIN users ON users.id = membership.user_id
      WHERE membership.family_id = $1 AND membership.role = 'owner'`,
    [familyId],
  );
  const owner = result.rows[0];
  if (!owner) throw new Error(`AGENT_FAMILY_OWNER_MISSING: family ${familyId} has no owner to tell`);
  return owner.telegram_user_id;
}

export const handleBotMembershipUpdate = createBotMembershipHandler({
  forgetWaitingGroup: (input) => groupCandidateRepository.forget(input),
  ownerTelegramChatId,
  publishApiKeys: () => apiKeyPublisher.publish(),
  recordBotMembership: (input) => groupConnectionRepository.recordBotMembership(input),
  recordWaitingGroup: (input) => groupCandidateRepository.recordAdded(input),
  sendToOwner: (chatId, text) => groupConnectionTelegram.sendToOwner(chatId, text),
  syncCommands: (reason) => syncPrivateQuestionCommands(reason),
  async stopSandboxes(groupId) {
    const client = await database().connect();
    try {
      await stopGroupSandboxes(client, groupId);
    } finally {
      client.release();
    }
  },
});
