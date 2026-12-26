/**
 * A removed member in the family's Telegram groups (#642).
 *
 * Exports:
 * - `GroupRemoval`, `GroupRemovalOutcome`: what happened in one family group.
 * - `FamilyGroupAccess`, `createFamilyGroupAccess`: removal and re-admission over an injected Bot API call; for tests.
 * - `familyGroupAccess`: the production one.
 *
 * Without their membership the bot neither answers nor records the person, but Telegram still shows them everything
 * written in the group. So the bot removes them itself where it may: Telegram asks for an administrator with the right to
 * restrict members, and lets nobody remove another administrator. Otherwise the owner is told to do it.
 *
 * A removal is a ban: it also keeps the person from coming back by an old link. The owner's new invitation lifts it.
 */
import { callTelegramApi } from "../../runtime/telegram/api.js";

import { TELEGRAM_API_REQUEST_TIMEOUT_MS } from "../../config.js";
import { database } from "../database.js";

/**
 * `absent`: not in the group any more; `administrator`: a person has to remove an administrator; `creator`: the group is
 * this person's own, and Telegram lets nobody remove them.
 */
export type GroupRemovalOutcome = "absent" | "administrator" | "creator" | "failed" | "no_rights" | "removed";

export interface GroupRemoval {
  readonly outcome: GroupRemovalOutcome;
  readonly title: string;
}

// Only a supergroup keeps a list of the banned; a basic group's removal lifts itself.
const SUPERGROUP_CHAT_ID_PREFIX = "-100";

interface FamilyGroupRow { readonly telegram_chat_id: string; readonly title: string }

type TelegramCall = (method: string, body: Record<string, boolean | number | string>) => Promise<{ readonly body: unknown; readonly ok: boolean; readonly status: number }>;

export interface FamilyGroupAccess {
  /** Returns the titles of the groups that still keep the person out: the owner has to lift that by hand. */
  readmit(input: { readonly familyId: string; readonly telegramUserId: string }): Promise<readonly string[]>;
  remove(input: { readonly familyId: string; readonly telegramUserId: string }): Promise<readonly GroupRemoval[]>;
}

const callBotApi: TelegramCall = async (method, body) => await callTelegramApi({
  body,
  botToken: process.env.TELEGRAM_BOT_TOKEN,
  fetch: (request, init) => fetch(request, { ...init, signal: AbortSignal.timeout(TELEGRAM_API_REQUEST_TIMEOUT_MS) }),
  method,
});

function result(answer: { readonly body: unknown; readonly ok: boolean; readonly status: number }, method: string): Record<string, unknown> {
  const value = typeof answer.body === "object" && answer.body !== null ? (answer.body as { result?: unknown }).result : undefined;
  if (!answer.ok || typeof value !== "object" || value === null) throw new Error(`${method} answered HTTP ${answer.status}`);
  return value as Record<string, unknown>;
}

function logged(code: string, error: unknown, group: FamilyGroupRow): void {
  console.error(JSON.stringify({ code, error: error instanceof Error ? error.message : String(error), telegramChatId: group.telegram_chat_id }));
}

async function familyGroups(familyId: string): Promise<FamilyGroupRow[]> {
  return (await database().query<FamilyGroupRow>(
    `SELECT telegram_chat_id, title FROM telegram_groups
      WHERE family_id = $1 AND type = 'family_private' AND disconnected_at IS NULL ORDER BY title, id`,
    [familyId],
  )).rows;
}

export function createFamilyGroupAccess(dependencies: {
  readonly call: TelegramCall;
  readonly groups: (familyId: string) => Promise<readonly FamilyGroupRow[]>;
}): FamilyGroupAccess {
  const { call } = dependencies;

  async function removeFrom(group: FamilyGroupRow, telegramUserId: string): Promise<GroupRemovalOutcome> {
    const chat_id = group.telegram_chat_id;
    const botId = result(await call("getMe", {}), "getMe").id;
    if (typeof botId !== "number") throw new Error("getMe returned no id");
    const bot = result(await call("getChatMember", { chat_id, user_id: botId }), "getChatMember");
    // Telegram answers about other people reliably only to an administrator, so this right is asked first.
    if (bot.status !== "administrator" || bot.can_restrict_members !== true) return "no_rights";
    const member = result(await call("getChatMember", { chat_id, user_id: Number(telegramUserId) }), "getChatMember");
    if (member.status === "left" || member.status === "kicked") return "absent";
    if (member.status === "creator") return "creator";
    if (member.status === "administrator") return "administrator";
    const banned = await call("banChatMember", { chat_id, user_id: Number(telegramUserId) });
    if (!banned.ok) throw new Error(`banChatMember answered HTTP ${banned.status}`);
    return "removed";
  }

  return {
    async remove({ familyId, telegramUserId }) {
      return await Promise.all((await dependencies.groups(familyId)).map(async (group) => {
        try {
          return { outcome: await removeFrom(group, telegramUserId), title: group.title };
        } catch (error) {
          logged("AGENT_FAMILY_GROUP_REMOVAL_FAILED", error, group);
          return { outcome: "failed" as const, title: group.title };
        }
      }));
    },

    async readmit({ familyId, telegramUserId }) {
      const supergroups = (await dependencies.groups(familyId)).filter((group) => group.telegram_chat_id.startsWith(SUPERGROUP_CHAT_ID_PREFIX));
      const closed = await Promise.all(supergroups.map(async (group) => {
        try {
          // `only_if_banned`: without it Telegram would throw out a person who is already back in the group.
          const answer = await call("unbanChatMember", { chat_id: group.telegram_chat_id, only_if_banned: true, user_id: Number(telegramUserId) });
          if (!answer.ok) throw new Error(`unbanChatMember answered HTTP ${answer.status}`);
          return [];
        } catch (error) {
          logged("AGENT_FAMILY_GROUP_READMISSION_FAILED", error, group);
          return [group.title];
        }
      }));
      return closed.flat();
    },
  };
}

export const familyGroupAccess = createFamilyGroupAccess({ call: callBotApi, groups: familyGroups });
