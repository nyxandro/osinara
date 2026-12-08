/**
 * The owner's links of external Telegram groups to the chats of the bot in Bitrix24 (#597).
 *
 * Exports:
 * - `createBitrix24Links`: the chats of the bot and the links over injected storage, groups and client, for tests.
 * - `bitrix24Links`: the same over the connector's storage and the core's groups.
 *
 * Key constructs:
 * - Only an external group is linked: a family group already sees the family's data, and the chat tool is built
 *   for a group with outsiders and its rights.
 * - A link is made with the titles the owner saw on the button; when the current ones differ, nothing is linked.
 *   Linking asks Bitrix for the chat again: Bitrix does not tell when the bot is removed from a chat.
 * - Rights only narrow without the button. A right is added by linking again, which waits for the button.
 * - Changes run under the connection's lock, the same one disconnecting takes, so a link never outlives it.
 */
import { activeGroup, familyGroup } from "../host/access.js";
import { type PoolClient, withConnectorLock } from "../host/database.js";
import { AGENT_DISPLAY_NAME } from "../host/identity.js";
import { AppError, isAppError } from "../host/tools.js";
import { type Bitrix24Client, bitrix24Client } from "./bitrix24-client.js";
import { botOf, webhookOf } from "./bitrix24-credentials.js";
import { botNotInChat } from "./bitrix24-errors.js";
import { type Bitrix24Chat, type Bitrix24Link, bitrix24LinkRepository } from "./bitrix24-link-repository.js";
import { type Bitrix24Connection, bitrix24Repository } from "./bitrix24-repository.js";
import { BITRIX24_DECLARATION } from "./connector.js";
import type { Bitrix24LinkInput } from "./tools/manage-bitrix24-input.js";

const CONNECTOR = BITRIX24_DECLARATION.name;
const DIALOG_ID = /^chat[1-9]\d*$/u;
// The bot's roles in a chat it belongs to; `guest` is Chat.get's answer for an open chat without it.
const MEMBER_ROLES = new Set(["manager", "member", "owner"]);

type LinkRepository = Pick<
  typeof bitrix24LinkRepository,
  "chat" | "chats" | "linkOfGroup" | "links" | "removeLink" | "saveChat" | "saveLink" | "setRights"
>;

interface Dependencies {
  client: Pick<Bitrix24Client, "chat">;
  groups: { activeGroup: typeof activeGroup; familyGroup: typeof familyGroup };
  links: LinkRepository;
  locked<T>(familyId: string, work: (tx: PoolClient) => Promise<T>): Promise<T>;
  repository: Pick<typeof bitrix24Repository, "connection">;
}

export interface Bitrix24ChatView {
  readonly botInChat: boolean;
  readonly chat: string;
  readonly title: string;
}

function refusal(code: string, message: string): AppError {
  return new AppError(code, message, { isExpectedRefusal: true });
}

export function notConnected(): AppError {
  return refusal("AGENT_BITRIX24_NOT_CONNECTED", "Битрикс24 не подключён. Подключить его может владелец в личном чате с ботом.");
}

function groupNotFound(): AppError {
  return refusal(
    "AGENT_BITRIX24_GROUP_NOT_FOUND",
    "Такой Telegram-группы нет среди подключённых групп семьи. Проверьте группу в списке групп и повторите.",
  );
}

function linkNotFound(): AppError {
  return refusal("AGENT_BITRIX24_LINK_NOT_FOUND", "У этой Telegram-группы нет связи с чатом Битрикс24.");
}

function chatNotFound(byNumber: boolean): AppError {
  return refusal(
    "AGENT_BITRIX24_CHAT_NOT_FOUND",
    byNumber
      ? `Чата с таким номером нет на портале Битрикс24 или бот «${AGENT_DISPLAY_NAME}» его не видит. Проверьте номер чата.`
      : `Среди чатов Битрикс24, куда добавлен бот «${AGENT_DISPLAY_NAME}», такого нет. Добавьте бота в нужный чат или назовите номер чата вида chat123 из его адреса в браузере.`,
  );
}

/** A title as the card shows it: control characters and runs of spaces become one space. */
function shown(title: string): string {
  return title.replace(/[\p{Cc}\p{Cf}]+/gu, " ").replace(/\s+/gu, " ").trim();
}

function viewOf(chat: Bitrix24Chat): Bitrix24ChatView {
  return { botInChat: chat.botMissingSince === null, chat: chat.dialogId, title: chat.title };
}

function sameRights(link: Bitrix24Link, rights: { canRead: boolean; canWrite: boolean }): boolean {
  return link.canRead === rights.canRead && link.canWrite === rights.canWrite;
}

export function createBitrix24Links(dependencies: Dependencies) {
  const { client, groups, links, locked, repository } = dependencies;

  /** The chat as Bitrix has it now, stored with its current title; a chat without the bot is refused. */
  async function askChat(connection: Bitrix24Connection, dialogId: string, knownTitle: string | null): Promise<Bitrix24Chat> {
    let found: Awaited<ReturnType<Bitrix24Client["chat"]>>;
    try {
      found = await client.chat(webhookOf(connection), botOf(connection), { dialogId, title: knownTitle ?? dialogId });
    } catch (error) {
      if (isAppError(error) && error.code === "AGENT_BITRIX24_CALL_FAILED" && error.details?.bitrixError === "CHAT_NOT_FOUND") {
        throw chatNotFound(true);
      }
      throw error;
    }
    const title = shown(found.name);
    if (!MEMBER_ROLES.has(found.role)) throw botNotInChat(title || dialogId, { botRole: found.role, method: "imbot.v2.Chat.get" });
    if (title === "") throw new Error("AGENT_BITRIX24_CHAT_TITLE_EMPTY: Chat.get returned a chat without a title");
    return await links.saveChat({ connectionId: connection.id, dialogId, title });
  }

  /** The chat by its number; one the connector has not seen yet, or saw without the bot, is asked of Bitrix. */
  async function chatByNumber(connection: Bitrix24Connection, dialogId: string): Promise<Bitrix24Chat> {
    const stored = await links.chat(connection.id, dialogId);
    if (stored !== null && stored.botMissingSince === null) return stored;
    return await askChat(connection, dialogId, stored?.title ?? null);
  }

  async function linkableGroup(familyId: string, telegramChatId: string) {
    const group = await groups.familyGroup(familyId, telegramChatId);
    if (group === null || !group.connected) throw groupNotFound();
    if (group.type !== "external") {
      throw refusal(
        "AGENT_BITRIX24_GROUP_NOT_EXTERNAL",
        "С чатом Битрикс24 можно связать только внешнюю Telegram-группу, а не семейную.",
      );
    }
    return group;
  }

  /** The group's link under the connection's lock; the group itself is looked up first. */
  async function changeLink<T>(
    familyId: string,
    telegramChatId: string,
    work: (tx: PoolClient, groupId: string) => Promise<T>,
  ): Promise<T> {
    const group = await groups.familyGroup(familyId, telegramChatId);
    if (group === null) throw groupNotFound();
    return await locked(familyId, (tx) => work(tx, group.groupId));
  }

  return {
    chatByNumber,

    /** The chats of the bot and the links of the groups, for the connection's status. */
    async overview(connection: Bitrix24Connection) {
      const chats = await links.chats(connection.id);
      const titles = new Map(chats.map((chat) => [chat.id, chat]));
      const linked = await Promise.all((await links.links(connection.id)).map(async (link) => {
        const group = await groups.activeGroup(link.groupId);
        const chat = titles.get(link.chatId)!;
        return {
          canRead: link.canRead,
          canWrite: link.canWrite,
          chat: chat.dialogId,
          chatTitle: chat.title,
          // Null while the owner keeps the group disconnected: the link waits and the group gets no chat tool.
          group: group === null ? null : { telegramChatId: group.telegramChatId, title: group.title },
          lastWriteAt: link.lastWriteAt?.toISOString() ?? null,
          lastWriteErrorCode: link.lastWriteErrorCode,
        };
      }));
      return { chats: chats.map(viewOf), links: linked };
    },

    async findChats(connection: Bitrix24Connection, query: string | undefined): Promise<Bitrix24ChatView[]> {
      if (query !== undefined && DIALOG_ID.test(query)) return [viewOf(await chatByNumber(connection, query))];
      const chats = await links.chats(connection.id);
      if (query === undefined) return chats.map(viewOf);
      const needle = shown(query).toLocaleLowerCase("ru");
      const found = chats.filter((chat) => shown(chat.title).toLocaleLowerCase("ru").includes(needle));
      if (found.length === 0) throw chatNotFound(false);
      return found.map(viewOf);
    },

    async link(connection: Bitrix24Connection, actorUserId: string, input: Bitrix24LinkInput) {
      if (!input.canRead && !input.canWrite) throw rightsEmpty();
      const group = await linkableGroup(connection.familyId, input.telegramChatId);
      const chat = await askChat(connection, input.chat, (await links.chat(connection.id, input.chat))?.title ?? null);
      if (shown(group.title) !== shown(input.groupTitle) || shown(chat.title) !== shown(input.chatTitle)) {
        throw refusal(
          "AGENT_BITRIX24_LINK_TITLES_CHANGED",
          "Название группы или чата не совпадает с показанным на кнопке подтверждения — связь не создана. Проверьте названия и подтвердите заново.",
        );
      }
      const rights = { canRead: input.canRead, canWrite: input.canWrite };
      const outcome = await locked(connection.familyId, async (tx) => {
        const current = await repository.connection(connection.familyId, tx);
        if (current?.id !== connection.id || current.status !== "active") throw notConnected();
        const before = await links.linkOfGroup(group.groupId, tx);
        if (before !== null && before.chatId === chat.id && sameRights(before, rights)) return { before, changed: false };
        await links.saveLink(tx, {
          ...rights, chatId: chat.id, connectionId: connection.id, createdBy: actorUserId, familyId: connection.familyId, groupId: group.groupId,
        });
        return { before, changed: true };
      });
      const replaced = outcome.before !== null && outcome.before.chatId !== chat.id
        ? (await links.chats(connection.id)).find((known) => known.id === outcome.before!.chatId)?.title ?? null
        : null;
      return {
        ...rights,
        changed: outcome.changed,
        chat: chat.dialogId,
        chatTitle: chat.title,
        group: group.title,
        ...(replaced === null ? {} : { replacedChat: replaced }),
      };
    },

    async setRights(familyId: string, actorUserId: string, input: { canRead: boolean; canWrite: boolean; telegramChatId: string }) {
      if (!input.canRead && !input.canWrite) throw rightsEmpty();
      const rights = { canRead: input.canRead, canWrite: input.canWrite };
      const link = await changeLink(familyId, input.telegramChatId, async (tx, groupId) => {
        const before = await links.linkOfGroup(groupId, tx);
        if (before === null) throw linkNotFound();
        if ((rights.canRead && !before.canRead) || (rights.canWrite && !before.canWrite)) {
          throw refusal(
            "AGENT_BITRIX24_RIGHTS_EXPANSION_NEEDS_LINK",
            "Добавить группе право можно, только связав её с чатом заново, — это подтверждает владелец кнопкой.",
          );
        }
        if (sameRights(before, rights)) return before;
        return (await links.setRights(tx, { ...rights, actorUserId, groupId }))!;
      });
      return { canRead: link.canRead, canWrite: link.canWrite };
    },

    async unlink(familyId: string, actorUserId: string, telegramChatId: string) {
      await changeLink(familyId, telegramChatId, async (tx, groupId) => {
        if ((await links.removeLink(tx, { actorUserId, groupId })) === null) throw linkNotFound();
      });
      return { unlinked: true };
    },
  };
}

function rightsEmpty(): AppError {
  return refusal(
    "AGENT_BITRIX24_RIGHTS_EMPTY",
    "Связь без прав не нужна: чтобы группа не видела чат и не писала в него, отвяжите её.",
  );
}

export const bitrix24Links = createBitrix24Links({
  client: bitrix24Client,
  groups: { activeGroup, familyGroup },
  links: bitrix24LinkRepository,
  locked: (familyId, work) => withConnectorLock(CONNECTOR, familyId, work),
  repository: bitrix24Repository,
});
