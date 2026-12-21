/**
 * Who may do what in which Bitrix24 chat, checked at every call of `bitrix24_chat` (#597).
 *
 * Exports:
 * - `ChatTarget`: the chat a call acts on, with its connection and, for a group, its link.
 * - `createChatAccess`: the checks over injected storage, for tests; `chatAccess`: over the connector's.
 * - `requireRight`, `requireWriter`: refusals of an action the link or the kind of turn does not allow.
 * - `mayWrite`: whether the kind of turn may write at all.
 * - `signature`: the line a message written at a person's request ends with, its names stripped of Bitrix's
 *   markup; none for an automation's.
 *
 * Key constructs:
 * - A group acts only on its link's chat; the owner in the private chat names any chat of the bot.
 * - Rights are read at the call, not when the tool was shown: a right taken away a minute ago is refused.
 * - Writing needs a person in the conversation or a run by schedule the owner confirmed; a wake-up, a background
 *   task's result and a delegated child only read [OWN-1].
 */
import type { ConnectorCaller } from "../host/caller.js";
import { AppError } from "../host/tools.js";
import { type Bitrix24Chat, type Bitrix24Link, bitrix24LinkRepository } from "./bitrix24-link-repository.js";
import { bitrix24Links, notConnected } from "./bitrix24-links.js";
import { type Bitrix24Connection, bitrix24Repository } from "./bitrix24-repository.js";

export interface ChatTarget {
  readonly chat: Bitrix24Chat;
  readonly connection: Bitrix24Connection;
  /** The group's link; null for the owner, who needs none. */
  readonly link: Bitrix24Link | null;
}

interface Dependencies {
  links: Pick<typeof bitrix24Links, "chatByNumber">;
  linkRepository: Pick<typeof bitrix24LinkRepository, "chatById" | "linkOfGroup">;
  repository: Pick<typeof bitrix24Repository, "connection">;
}

function rightMissing(right: "read" | "write", chatTitle: string): AppError {
  const what = right === "read" ? "читать чат" : "писать в чат";
  return new AppError(
    "AGENT_BITRIX24_RIGHT_MISSING",
    `Для этой группы не разрешено ${what} Битрикс24 «${chatTitle}». Изменить права может владелец в личном чате с ботом.`,
    { isExpectedRefusal: true },
  );
}

export function isOwnerCaller(caller: ConnectorCaller): boolean {
  return caller.role === "owner" && caller.zone === "private";
}

export function isGroupCaller(caller: ConnectorCaller): caller is ConnectorCaller & { groupId: string } {
  return caller.role === "group" && caller.groupId !== undefined;
}

export function createChatAccess(dependencies: Dependencies) {
  const { linkRepository, links, repository } = dependencies;

  async function activeConnection(familyId: string): Promise<Bitrix24Connection> {
    const connection = await repository.connection(familyId);
    if (connection === null || connection.status !== "active") throw notConnected();
    return connection;
  }

  return {
    activeConnection,

    /** The chat the call acts on; a group without a link now has no chat at all. */
    async target(caller: ConnectorCaller, chat: string | undefined): Promise<ChatTarget> {
      if (isOwnerCaller(caller)) {
        if (chat === undefined) throw new Error("AGENT_BITRIX24_CHAT_REQUIRED: the owner's variant always names a chat");
        const connection = await activeConnection(caller.familyId);
        return { chat: await links.chatByNumber(connection, chat), connection, link: null };
      }
      // The tool is built only for the owner and a linked group; anyone else reaching it is refused.
      if (!isGroupCaller(caller)) {
        throw new AppError("AGENT_BITRIX24_RIGHT_MISSING", "В этом чате нет доступа к Битрикс24.", { isExpectedRefusal: true });
      }
      const connection = await activeConnection(caller.familyId);
      const link = await linkRepository.linkOfGroup(caller.groupId);
      if (link === null || link.connectionId !== connection.id) {
        throw new AppError(
          "AGENT_BITRIX24_RIGHT_MISSING",
          "Эта группа больше не связана с чатом Битрикс24. Связать её может владелец в личном чате с ботом.",
          { isExpectedRefusal: true },
        );
      }
      // The link's chat belongs to its connection: the table's foreign key holds it.
      const linked = (await linkRepository.chatById(link.chatId))!;
      return { chat: linked, connection, link };
    },
  };
}

export function requireRight(target: ChatTarget, right: "read" | "write"): void {
  if (target.link === null) return;
  if (right === "read" ? target.link.canRead : target.link.canWrite) return;
  throw rightMissing(right, target.chat.title);
}

/**
 * A person in the conversation, a wake-up that goes on with the person's own task (#618), or a run of an automation
 * the owner made; nothing else writes [OWN-1]. A child the run delegated to carries the run's scenario but is not the
 * run, and a background task's result is not a wake-up.
 */
export function mayWrite(caller: ConnectorCaller): boolean {
  return caller.presence === "live" || caller.presence === "wakeup"
    || (caller.presence === "scenario" && caller.scenario?.kind === "schedule");
}

export function requireWriter(caller: ConnectorCaller): void {
  if (mayWrite(caller)) return;
  throw new AppError(
    "AGENT_BITRIX24_BACKGROUND_WRITE_DENIED",
    "Писать в Битрикс24 можно по просьбе человека в разговоре или из автоматизации, которую создал владелец. "
      + "Итоги фоновых задач, сами фоновые задачи и подагенты только читают.",
    { isExpectedRefusal: true },
  );
}

// Bitrix reads [..] as markup — a link, a mention, a button — and a name with «(@…)» would pass for another person.
// Control and invisible format characters (a line break, a right-to-left override) would change how the line reads.
const NAME_MARKUP = /[@()[\]\p{Cc}\p{Cf}]/gu;
const TITLE_MARKUP = /[[\]\p{Cc}\p{Cf}]/gu;

function cleaned(text: string | null | undefined, markup: RegExp): string | null {
  if (text === null || text === undefined) return null;
  const plain = text.replace(markup, " ").replace(/\s+/gu, " ").trim();
  return plain === "" ? null : plain;
}

/**
 * «— по просьбе {имя} (@{ник}) из Telegram «{группа}»» or, for the owner, «— по просьбе владельца»; null for a run
 * by schedule, the group's or the owner's: this tool is given only to the owner's automations, so there is nobody
 * else to name, and the owner does not want an automation's messages signed (10.12.2026). Names are labels only: a
 * missing one is left out, never invented, and people choose them, so what Bitrix would read as markup is taken out.
 */
export function signature(
  caller: ConnectorCaller,
  names: { readonly author: { readonly displayName: string | null; readonly username: string | null } | null; readonly groupTitle: string | null },
): string | null {
  if (caller.scenario?.kind === "schedule") return null;
  if (!isGroupCaller(caller)) return "— по просьбе владельца";
  const groupTitle = cleaned(names.groupTitle, TITLE_MARKUP);
  const group = groupTitle === null ? "из Telegram" : `из Telegram «${groupTitle}»`;
  // A Telegram username is letters, digits and underscores only.
  const nick = names.author?.username ? `@${names.author.username}` : null;
  const name = cleaned(names.author?.displayName, NAME_MARKUP);
  const who = name === null ? nick : (nick === null ? name : `${name} (${nick})`);
  return who === null ? `— ${group}` : `— по просьбе ${who} ${group}`;
}

export const chatAccess = createChatAccess({
  links: bitrix24Links,
  linkRepository: bitrix24LinkRepository,
  repository: bitrix24Repository,
});
