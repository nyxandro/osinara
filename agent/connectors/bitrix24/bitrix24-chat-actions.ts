/**
 * What `bitrix24_chat` does in a chat it may act on (#597).
 *
 * Exports:
 * - `createChatActions`: send, upload, read and status over injected client, files and storage, for tests.
 * - `chatActions`: the same over the connector's client, the caller's workspace and storage.
 *
 * Key constructs:
 * - Bitrix reads and answers a message by its number alone, and the bot can read open chats it is not in. So every
 *   message read or answered is checked to be in the call's own chat: a number from another chat is refused.
 * - A write is never repeated. Each one's outcome is kept on the link: when something was delivered and the code of
 *   the last refusal; a refusal because the bot is not in the chat marks the chat, a delivered write clears the mark.
 *   Recording it may fail; the caller still hears what happened to the write.
 * - Reading asks Bitrix whether the bot is still in the chat: an open chat stays readable to a bot taken out of it.
 * - A folder goes as zip parts one after another; the first failure stops the rest. Files are deleted only after
 *   every part is in the chat, and only the files that were packed. A message may delete a folder once it is in the
 *   chat — the summary that closes a daily archive — and only the files that were there before it went.
 * - What Bitrix returns of a chat is untrusted data: people of the company write it.
 */
import { posix } from "node:path";

import {
  listCallerFolder,
  readCallerFile,
  removeCallerFiles,
  validateWorkspacePath,
  type WorkspaceScope,
  type WorkspaceStoredFile,
} from "../host/files.js";
import { connectorLog } from "../host/log.js";
import { AppError, isAppError } from "../host/tools.js";
import { ARCHIVE_PART_MAX_BYTES, archivePartName, planArchiveParts, safeFileName, zipArchive } from "./bitrix24-archive.js";
import { errorText } from "./bitrix24-capture.js";
import type { ChatTarget } from "./bitrix24-chat-access.js";
import { type Bitrix24Client, bitrix24Client, botIsMember } from "./bitrix24-client.js";
import { botOf, webhookOf } from "./bitrix24-credentials.js";
import { botNotInChat } from "./bitrix24-errors.js";
import { bitrix24LinkRepository } from "./bitrix24-link-repository.js";
import { BITRIX24_DECLARATION } from "./connector.js";
import { BITRIX24_READ_LIMIT_MAX, BITRIX24_TEXT_MAX_LENGTH } from "./tools/bitrix24-chat-input.js";

const log = connectorLog(BITRIX24_DECLARATION.name);
// A page of messages the model reads at once; a longer message is cut, the rest come with the next page.
const READ_PAGE_MAX_CHARACTERS = 40_000;
const WORKSPACE_PATH_REFUSALS = new Set(["AGENT_WORKSPACE_FILE_NOT_FOUND", "AGENT_WORKSPACE_PATH_INVALID"]);

type FileContext = Parameters<typeof removeCallerFiles>[0];

interface Dependencies {
  client: Pick<Bitrix24Client, "chat" | "messageContext" | "sendMessage" | "uploadFile">;
  files: {
    list: typeof listCallerFolder;
    read: typeof readCallerFile;
    remove: typeof removeCallerFiles;
  };
  linkRepository: Pick<typeof bitrix24LinkRepository, "recordWrite" | "setBotMissing">;
  partMaxBytes: number;
}

function refusal(code: string, message: string): AppError {
  return new AppError(code, message, { isExpectedRefusal: true });
}

function chatNumber(target: ChatTarget): number {
  return Number(target.chat.dialogId.slice("chat".length));
}

function messageNotInChat(messageId: number, target: ChatTarget): AppError {
  return refusal("AGENT_BITRIX24_MESSAGE_NOT_IN_CHAT", `Сообщения с номером ${messageId} нет в чате Битрикс24 «${target.chat.title}».`);
}

/** The text with the signature under it; an unsigned write (`null`) keeps the text as it is, even none. */
function signed(text: string, signature: string | null): string;
function signed(text: string | undefined, signature: string | null): string | undefined;
function signed(text: string | undefined, signature: string | null): string | undefined {
  const full = signature === null ? text : (text === undefined ? signature : `${text}\n\n${signature}`);
  if (full !== undefined && full.length > BITRIX24_TEXT_MAX_LENGTH) {
    throw refusal("AGENT_BITRIX24_TEXT_TOO_LONG", "Сообщение длиннее 20 000 знаков — сократите его или отправьте файлом.");
  }
  return full;
}

function pathInvalid(path: string, cause?: unknown): AppError {
  return new AppError("AGENT_BITRIX24_PATH_INVALID", `Файл или папка «${path}» не найдены в папке чата.`, {
    cause: cause instanceof Error ? cause : undefined,
    isExpectedRefusal: true,
  });
}

/**
 * Parts already in the chat are never sent again, so any failure of a later one, even a defect, is told with them.
 * A part that may have arrived keeps the code that forbids sending it again.
 */
function partial(sent: readonly { messageId: number }[], failedPart: number, parts: number, target: ChatTarget, error: unknown): AppError {
  const done = sent.length === 1 ? "ушла часть 1" : `ушли части 1–${sent.length}`;
  const head = `В чат Битрикс24 «${target.chat.title}» ${done} из ${parts} (сообщения ${sent.map((part) => part.messageId).join(", ")})`;
  const cause = error instanceof Error ? error : undefined;
  const details = { failedPart, parts };
  if (isAppError(error) && error.code === "AGENT_BITRIX24_OUTCOME_UNKNOWN") {
    return new AppError(
      "AGENT_BITRIX24_OUTCOME_UNKNOWN",
      `${head}; неизвестно, дошла ли часть ${failedPart}. Проверьте чат, прежде чем отправлять снова. Папка не удалена.`,
      { cause, details },
    );
  }
  const reason = isAppError(error) ? errorText(error) : "внутренняя ошибка при подготовке части.";
  return new AppError("AGENT_BITRIX24_UPLOAD_PARTIAL", `${head}; часть ${failedPart} не загружена: ${reason} Папка не удалена.`, {
    cause,
    details,
    // Only an expected refusal stays one: anything else is logged as an error with its cause.
    isExpectedRefusal: isAppError(error) && error.isExpectedRefusal,
  });
}

export function createChatActions(dependencies: Dependencies) {
  const { client, files, linkRepository } = dependencies;

  /**
   * Records what Bitrix said on the link and the chat. Bitrix's answer is what the caller hears: a failure here is
   * logged and never turns a delivered message or an allowed read into a failure, or replaces Bitrix's refusal.
   */
  async function bookkeep(target: ChatTarget, record: () => Promise<void>): Promise<void> {
    try {
      await record();
    } catch (error) {
      log.error("AGENT_BITRIX24_BOOKKEEPING_FAILED", {
        errorCode: isAppError(error) ? error.code : "unexpected",
        errorMessage: error instanceof Error ? error.message : String(error),
        linked: target.link !== null,
      });
    }
  }

  /** The chat's mark that the bot is not in it, set or cleared to match what Bitrix just said. */
  async function markBot(target: ChatTarget, missing: boolean): Promise<void> {
    if ((target.chat.botMissingSince !== null) !== missing) await linkRepository.setBotMissing(target.chat.id, missing);
  }

  /** One write to Bitrix and its outcome on the link and the chat; the write itself is never repeated. */
  async function written<T>(target: ChatTarget, write: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await write();
    } catch (error) {
      if (isAppError(error) && error.code.startsWith("AGENT_BITRIX24_")) {
        await bookkeep(target, async () => {
          if (target.link !== null) await linkRepository.recordWrite(target.link.id, { delivered: false, errorCode: error.code });
          if (error.code === "AGENT_BITRIX24_BOT_NOT_IN_CHAT") await linkRepository.setBotMissing(target.chat.id, true);
        });
      }
      throw error;
    }
    await bookkeep(target, async () => {
      if (target.link !== null) await linkRepository.recordWrite(target.link.id, { delivered: true, errorCode: null });
      await markBot(target, false);
    });
    return result;
  }

  /**
   * Bitrix lets a bot read an open chat it is not in and tells nobody when the bot is removed, so reading asks
   * first: once the company takes the bot out, the chat is no longer read.
   */
  async function requireBotInChat(target: ChatTarget): Promise<void> {
    let role: string;
    try {
      ({ role } = await client.chat(webhookOf(target.connection), botOf(target.connection), {
        dialogId: target.chat.dialogId, title: target.chat.title,
      }));
    } catch (error) {
      if (isAppError(error) && error.code === "AGENT_BITRIX24_BOT_NOT_IN_CHAT") await bookkeep(target, () => markBot(target, true));
      throw error;
    }
    if (!botIsMember(role)) {
      await bookkeep(target, () => markBot(target, true));
      throw botNotInChat(target.chat.title, { botRole: role, method: "imbot.v2.Chat.get" });
    }
    await bookkeep(target, () => markBot(target, false));
  }

  async function context(target: ChatTarget, messageId: number, range: number) {
    let answer: Awaited<ReturnType<Bitrix24Client["messageContext"]>>;
    try {
      answer = await client.messageContext(webhookOf(target.connection), botOf(target.connection), {
        chat: { dialogId: target.chat.dialogId, title: target.chat.title }, messageId, range,
      });
    } catch (error) {
      const bitrixError = isAppError(error) && error.code === "AGENT_BITRIX24_CALL_FAILED" ? error.details?.bitrixError : undefined;
      if (bitrixError === "MESSAGE_NOT_FOUND") throw messageNotInChat(messageId, target);
      if (bitrixError === "MESSAGE_ACCESS_DENIED") {
        throw refusal("AGENT_BITRIX24_MESSAGE_HIDDEN", `Сообщения чата Битрикс24 «${target.chat.title}» до добавления бота ему не видны.`);
      }
      throw error;
    }
    if (answer.messages.some((message) => message.chatId !== chatNumber(target))) throw messageNotInChat(messageId, target);
    return answer;
  }

  /** The file or the folder at `path`: the core refuses a folder path for a file and a file path for a folder. */
  async function located(ctx: FileContext, scope: WorkspaceScope, path: string) {
    try {
      return { files: await files.list(ctx, scope, path), kind: "folder" as const };
    } catch (error) {
      if (!isAppError(error) || !WORKSPACE_PATH_REFUSALS.has(error.code)) throw error;
    }
    try {
      return { file: await files.read(ctx, scope, path), kind: "file" as const };
    } catch (error) {
      if (isAppError(error) && WORKSPACE_PATH_REFUSALS.has(error.code)) throw pathInvalid(path, error);
      throw error;
    }
  }

  async function upload(target: ChatTarget, file: { content: Buffer; message: string | undefined; name: string }) {
    return await written(target, () => client.uploadFile(webhookOf(target.connection), botOf(target.connection), {
      chat: { dialogId: target.chat.dialogId, title: target.chat.title }, ...file,
    }));
  }

  async function sendFolder(
    ctx: FileContext,
    target: ChatTarget,
    folder: { files: readonly WorkspaceStoredFile[]; name: string; path: string; scope: WorkspaceScope },
    caption: { first: string | undefined; rest: string | undefined },
  ) {
    const parts = planArchiveParts(folder.files, dependencies.partMaxBytes);
    const sent: { messageId: number; name: string }[] = [];
    for (const [index, part] of parts.entries()) {
      const name = archivePartName(folder.name, index + 1, parts.length);
      try {
        const entries = [];
        for (const entry of part) {
          const { bytes } = await files.read(ctx, folder.scope, entry.path);
          entries.push({ bytes, modifiedAt: entry.updatedAt, name: posix.relative(folder.path, entry.path) });
        }
        const { messageId } = await upload(target, { content: zipArchive(entries), message: index === 0 ? caption.first : caption.rest, name });
        sent.push({ messageId, name });
      } catch (error) {
        if (index === 0) throw error;
        throw partial(sent, index + 1, parts.length, target, error);
      }
    }
    return sent;
  }

  async function removeSent(ctx: FileContext, scope: WorkspaceScope, paths: readonly string[]) {
    try {
      return { removed: (await files.remove(ctx, scope, paths)).length };
    } catch (error) {
      // Everything is in the chat already: the call succeeded, and a failed cleanup must not read as a failed send.
      log.warn("AGENT_BITRIX24_UPLOAD_CLEANUP_FAILED", { errorCode: isAppError(error) ? error.code : "unexpected", files: paths.length });
      return { removeError: isAppError(error) ? errorText(error) : "Не удалось удалить отправленные файлы." };
    }
  }

  return {
    status(target: ChatTarget) {
      return {
        botInChat: target.chat.botMissingSince === null,
        chat: target.chat.dialogId,
        chatTitle: target.chat.title,
        ...(target.link === null ? {} : {
          canRead: target.link.canRead,
          canWrite: target.link.canWrite,
          lastWriteAt: target.link.lastWriteAt?.toISOString() ?? null,
          lastWriteErrorCode: target.link.lastWriteErrorCode,
        }),
      };
    },

    async read(target: ChatTarget, input: { before?: number; limit?: number }) {
      const center = input.before ?? target.chat.lastMessageId;
      if (center === 0) {
        return { chatTitle: target.chat.title, messages: [], nextBefore: null, note: "The bot has seen no message in this chat since it was added." };
      }
      await requireBotInChat(target);
      const limit = input.limit ?? BITRIX24_READ_LIMIT_MAX;
      const answer = await context(target, center, limit);
      const page = answer.messages
        .filter((message) => (input.before === undefined ? message.id <= center : message.id < center))
        .sort((left, right) => left.id - right.id)
        .slice(-limit);
      const authors = new Map(answer.users.map((user) => [user.id, user.name]));
      const shown: { author: string | null; date: string; fromAgent?: true; id: number; system?: true; text: string; truncated?: true }[] = [];
      let characters = 0;
      for (const message of [...page].reverse()) {
        const room = READ_PAGE_MAX_CHARACTERS - characters;
        if (shown.length > 0 && message.text.length > room) break;
        const text = message.text.length > room ? message.text.slice(0, room) : message.text;
        characters += text.length;
        shown.unshift({
          author: message.isSystem ? null : authors.get(message.authorId) ?? null,
          date: message.date,
          id: message.id,
          text,
          ...(message.authorId === target.connection.botId ? { fromAgent: true as const } : {}),
          ...(message.isSystem ? { system: true as const } : {}),
          ...(text.length < message.text.length ? { truncated: true as const } : {}),
        });
      }
      const more = shown.length < page.length || answer.hasPrevPage;
      return {
        chatTitle: target.chat.title,
        messages: shown,
        nextBefore: more && shown.length > 0 ? shown[0]!.id : null,
        ...(more ? {} : { note: "No earlier messages are visible to the bot: the chat has none, or hides its history from before the bot was added." }),
      };
    },

    /** `cleanup` is found before the message goes, so a wrong path refuses the call instead of following it. */
    async send(
      target: ChatTarget,
      input: { replyTo?: number; text: string },
      signature: string | null,
      cleanup?: { ctx: FileContext; path: string; scope: WorkspaceScope },
    ) {
      const text = signed(input.text, signature);
      if (input.replyTo !== undefined) {
        const answer = await context(target, input.replyTo, 1);
        if (!answer.messages.some((message) => message.id === input.replyTo)) throw messageNotInChat(input.replyTo, target);
      }
      const doomed = cleanup === undefined ? null : await located(cleanup.ctx, cleanup.scope, cleanup.path);
      const { messageId } = await written(target, () => client.sendMessage(webhookOf(target.connection), botOf(target.connection), {
        chat: { dialogId: target.chat.dialogId, title: target.chat.title }, replyId: input.replyTo, text,
      }));
      if (cleanup === undefined || doomed === null) return { chatTitle: target.chat.title, messageId };
      const paths = doomed.kind === "file" ? [doomed.file.file.path] : doomed.files.map((file) => file.path);
      return { chatTitle: target.chat.title, messageId, ...await removeSent(cleanup.ctx, cleanup.scope, paths) };
    },

    async upload(
      ctx: FileContext,
      target: ChatTarget,
      input: { archivePrefix: string | null; path: string; removeAfterUpload?: boolean; scope: WorkspaceScope; text?: string },
      signature: string | null,
    ) {
      const caption = { first: signed(input.text, signature), rest: signature ?? undefined };
      const found = await located(ctx, input.scope, input.path);
      let sent: { messageId: number; name: string }[];
      let paths: string[];
      if (found.kind === "file") {
        const name = posix.basename(found.file.file.path);
        const { messageId } = await upload(target, { content: found.file.bytes, message: caption.first, name });
        sent = [{ messageId, name }];
        paths = [found.file.file.path];
      } else {
        if (found.files.length === 0) throw refusal("AGENT_BITRIX24_PATH_INVALID", `В папке «${input.path}» нет файлов.`);
        const folder = validateWorkspacePath(input.path);
        // «{группа} {папка}.zip» in a group, «{папка}.zip» in the owner's chat: the folder is named after its day.
        const name = safeFileName(input.archivePrefix === null ? posix.basename(folder) : `${input.archivePrefix} ${posix.basename(folder)}`);
        sent = await sendFolder(ctx, target, { files: found.files, name, path: folder, scope: input.scope }, caption);
        paths = found.files.map((file) => file.path);
      }
      return {
        chatTitle: target.chat.title,
        messages: sent,
        ...(input.removeAfterUpload === true ? await removeSent(ctx, input.scope, paths) : {}),
      };
    },
  };
}

export const chatActions = createChatActions({
  client: bitrix24Client,
  files: { list: listCallerFolder, read: readCallerFile, remove: removeCallerFiles },
  linkRepository: bitrix24LinkRepository,
  partMaxBytes: ARCHIVE_PART_MAX_BYTES,
});
