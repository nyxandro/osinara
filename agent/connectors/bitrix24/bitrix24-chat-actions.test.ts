/**
 * What `bitrix24_chat` does in its chat.
 *
 * Constructs covered:
 * - A folder goes as numbered zip parts, the caption on the first; a failure stops the rest, keeps the folder and
 *   says which parts went. Files are deleted only after every part, and only those that were packed.
 * - A file goes as it is; a path that is neither is refused.
 * - An unsigned write (an automation's) carries only what the model wrote: no caption is invented for a file.
 * - Reading goes back page by page from the last message the bot saw, says when nothing earlier is visible, and
 *   refuses a message of another chat; so does answering one.
 * - A refusal because the bot is not in the chat marks the chat; a text over Bitrix's limit is refused unsent.
 * - Reading asks Bitrix whether the bot is still in the chat: a bot taken out of an open chat reads no more.
 * - A delivered write stays delivered when recording it fails; a part that cannot be read still says which went.
 * - A message that closes a daily archive deletes the folder once it is in the chat, and only the files that were
 *   there before it went; a wrong path refuses the message unsent, a refused message keeps the folder.
 */
import { unzipSync } from "fflate";
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../host/tools.js";
import type { ChatTarget } from "./bitrix24-chat-access.js";
import { createChatActions } from "./bitrix24-chat-actions.js";
import type { Bitrix24ContextMessage } from "./bitrix24-client.js";
import type { Bitrix24Connection } from "./bitrix24-repository.js";

vi.mock("./bitrix24-credentials.js", () => ({
  botOf: () => ({ id: 456, token: "bot-token" }),
  webhookOf: () => ({ host: "example.bitrix24.ru", token: "webhook-token", userId: 1 }),
}));

const TARGET: ChatTarget = {
  chat: { botMissingSince: null, connectionId: "connection-1", dialogId: "chat5", id: "id-chat5", joinedAt: new Date(0), lastMessageId: 120, title: "Проект Альфа" },
  connection: { botId: 456, familyId: "family-1", id: "connection-1", status: "active" } as Bitrix24Connection,
  link: { canRead: true, canWrite: true, chatId: "id-chat5", connectionId: "connection-1", familyId: "family-1", groupId: "group-1", id: "link-1", lastWriteAt: null, lastWriteErrorCode: null },
};
const FOLDER = ["archive/2026-12-07/chat.txt", "archive/2026-12-07/files/1-a.jpg", "archive/2026-12-07/files/2-b.jpg"];
const SIGNATURE = "— по просьбе Иван Петров (@ivan) из Telegram «Клиент Альфа»";

function message(id: number, chatId = 5, text = `сообщение ${id}`): Bitrix24ContextMessage {
  return { authorId: id === 100 ? 456 : 7, chatId, date: "2026-12-07T10:00:00+03:00", id, isSystem: false, params: [], text };
}

function setup() {
  const uploads: { message: string | undefined; name: string; entries: string[] }[] = [];
  const client = {
    chat: vi.fn(async (): Promise<{ dialogId: string; id: number; name: string; role: string; type: string }> => ({
      dialogId: "chat5", id: 5, name: "Проект Альфа", role: "member", type: "chat",
    })),
    messageContext: vi.fn(async (_webhook: unknown, _bot: unknown, request: { messageId: number; range: number }) => {
      const ids = Array.from({ length: 2 * request.range + 1 }, (_, index) => request.messageId - request.range + index).filter((id) => id > 60);
      return { hasNextPage: false, hasPrevPage: ids[0]! > 61, messages: ids.map((id) => message(id)), users: [{ bot: false, id: 7, name: "Мария" }] };
    }),
    sendMessage: vi.fn(async () => ({ messageId: 901 })),
    uploadFile: vi.fn(async (_webhook: unknown, _bot: unknown, file: { content: Buffer; message?: string; name: string }) => {
      uploads.push({ entries: Object.keys(unzipSync(new Uint8Array(file.content))).sort(), message: file.message, name: file.name });
      return { fileId: uploads.length, messageId: 900 + uploads.length };
    }),
  };
  const files = {
    list: vi.fn(async (_ctx: unknown, _scope: unknown, path: string) => {
      if (path !== "archive/2026-12-07") throw new AppError("AGENT_WORKSPACE_PATH_INVALID", "Путь workspace должен указывать на каталог");
      return FOLDER.map((file) => ({ byteSize: 400, path: file, updatedAt: new Date("2026-12-07T10:00:00Z") }));
    }),
    read: vi.fn(async (_ctx: unknown, _scope: unknown, path: string) => {
      if (path === "missing.pdf") throw new AppError("AGENT_WORKSPACE_FILE_NOT_FOUND", "Файл не найден в выбранном workspace");
      return { bytes: Buffer.from(`содержимое ${path}`), file: { byteSize: 10, path } as never, workspaceId: "workspace-1" };
    }),
    remove: vi.fn(async (_ctx: unknown, _scope: unknown, paths: readonly string[]) => [...paths]),
  };
  const linkRepository = { recordWrite: vi.fn(async () => undefined), setBotMissing: vi.fn(async () => undefined) };
  // One packed file per part: each costs 400 bytes plus its headers.
  const actions = createChatActions({ client, files, linkRepository, partMaxBytes: 700 });
  const upload = (input: { path: string; removeAfterUpload?: boolean; text?: string }, signature: string | null = SIGNATURE) =>
    actions.upload({} as never, TARGET, { archivePrefix: "Клиент Альфа", scope: "group", ...input }, signature);
  return { actions, client, files, linkRepository, upload, uploads };
}

describe("sending a folder", () => {
  it("sends numbered zip parts with the caption on the first, then deletes what was packed", async () => {
    const { files, upload, uploads } = setup();

    await expect(upload({ path: "archive/2026-12-07", removeAfterUpload: true, text: "Архив за день" })).resolves.toEqual({
      chatTitle: "Проект Альфа",
      messages: [1, 2, 3].map((part) => ({ messageId: 900 + part, name: `Клиент Альфа 2026-12-07 (${part} из 3).zip` })),
      removed: 3,
    });
    expect(uploads.map((part) => part.entries)).toEqual([["chat.txt"], ["files/1-a.jpg"], ["files/2-b.jpg"]]);
    expect(uploads.map((part) => part.message)).toEqual([`Архив за день\n\n${SIGNATURE}`, SIGNATURE, SIGNATURE]);
    expect(files.remove).toHaveBeenCalledWith({}, "group", FOLDER);
  });

  it("sends an unsigned folder with only its caption on the first part, and an unsigned file without one", async () => {
    const { client, upload, uploads } = setup();

    await upload({ path: "archive/2026-12-07", text: "Архив за день" }, null);
    expect(uploads.map((part) => part.message)).toEqual(["Архив за день", undefined, undefined]);

    uploads.length = 0;
    await upload({ path: "archive/2026-12-07" }, null);
    expect(uploads.map((part) => part.message)).toEqual([undefined, undefined, undefined]);

    client.uploadFile.mockClear();
    client.uploadFile.mockImplementationOnce(async () => ({ fileId: 1, messageId: 905 }));
    await upload({ path: "report.pdf" }, null);
    expect(client.uploadFile.mock.calls[0]!.at(2)).toEqual(expect.objectContaining({ message: undefined, name: "report.pdf" }));
  });

  it("stops at a failed part, keeps the folder and says which parts went", async () => {
    const { client, files, linkRepository, upload } = setup();
    client.uploadFile.mockImplementationOnce(async () => ({ fileId: 1, messageId: 901 }))
      .mockImplementationOnce(async () => {
        throw new AppError("AGENT_BITRIX24_STORAGE_FULL", "На Диске Битрикс24 закончилось место — файл не загружен.", { isExpectedRefusal: true });
      });

    const error = await upload({ path: "archive/2026-12-07", removeAfterUpload: true }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "AGENT_BITRIX24_UPLOAD_PARTIAL" });
    expect((error as Error).message).toContain("ушла часть 1 из 3 (сообщения 901); часть 2 не загружена");
    expect((error as Error).message).toContain("AGENT_BITRIX24_STORAGE_FULL");
    expect(client.uploadFile).toHaveBeenCalledTimes(2);
    expect(files.remove).not.toHaveBeenCalled();
    expect(linkRepository.recordWrite).toHaveBeenLastCalledWith("link-1", { delivered: false, errorCode: "AGENT_BITRIX24_STORAGE_FULL" });
  });

  it("says which parts went when a later part cannot be read, whatever the failure", async () => {
    for (const failure of [
      new AppError("AGENT_WORKSPACE_FILE_NOT_FOUND", "Файл не найден в выбранном workspace", { isExpectedRefusal: true }),
      new Error("EIO: i/o error, read"),
      new AppError("AGENT_WORKSPACE_ACCESS_DENIED", "Нет доступа к workspace"),
    ]) {
      const { client, files, upload } = setup();
      files.read.mockImplementation(async (_ctx: unknown, _scope: unknown, path: string) => {
        if (path.endsWith("2-b.jpg")) throw failure;
        return { bytes: Buffer.from(`содержимое ${path}`), file: { byteSize: 10, path } as never, workspaceId: "workspace-1" };
      });

      const error = await upload({ path: "archive/2026-12-07", removeAfterUpload: true }).catch((caught: unknown) => caught);

      // A defect is not an expected refusal, so it is logged as an error; the workspace's own refusal stays expected.
      expect(error).toMatchObject({ code: "AGENT_BITRIX24_UPLOAD_PARTIAL", isExpectedRefusal: failure instanceof AppError && failure.isExpectedRefusal });
      expect((error as Error).message).toContain("ушли части 1–2 из 3 (сообщения 901, 902); часть 3 не загружена");
      expect((error as Error).cause).toBe(failure);
      expect(client.uploadFile).toHaveBeenCalledTimes(2);
      expect(files.remove).not.toHaveBeenCalled();
    }
  });

  it("says it is unknown whether a later part arrived, so nobody sends it again blindly", async () => {
    const { client, files, upload } = setup();
    client.uploadFile.mockImplementationOnce(async () => ({ fileId: 1, messageId: 901 }))
      .mockImplementationOnce(async () => {
        throw new AppError("AGENT_BITRIX24_OUTCOME_UNKNOWN", "Не удалось узнать, дошло ли до чата Битрикс24 «Проект Альфа».");
      });

    const error = await upload({ path: "archive/2026-12-07", removeAfterUpload: true }).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ code: "AGENT_BITRIX24_OUTCOME_UNKNOWN" });
    expect((error as Error).message).toContain("ушла часть 1 из 3 (сообщения 901); неизвестно, дошла ли часть 2");
    expect(client.uploadFile).toHaveBeenCalledTimes(2);
    expect(files.remove).not.toHaveBeenCalled();
  });

  it("sends a file as it is and refuses a path that is neither a file nor a folder", async () => {
    const { upload, uploads, client } = setup();
    client.uploadFile.mockImplementationOnce(async () => ({ fileId: 1, messageId: 905 }));

    await expect(upload({ path: "report.pdf" })).resolves.toEqual({ chatTitle: "Проект Альфа", messages: [{ messageId: 905, name: "report.pdf" }] });
    expect(client.uploadFile.mock.calls[0]!.at(2)).toMatchObject({ content: Buffer.from("содержимое report.pdf"), message: SIGNATURE, name: "report.pdf" });
    await expect(upload({ path: "missing.pdf" })).rejects.toMatchObject({ code: "AGENT_BITRIX24_PATH_INVALID" });
    expect(uploads).toEqual([]);
  });
});

describe("reading the chat", () => {
  it("goes back page by page from the last message the bot saw", async () => {
    const { actions } = setup();

    const first = await actions.read(TARGET, { limit: 20 });
    expect(first.messages.map((entry) => entry.id)).toEqual(Array.from({ length: 20 }, (_, index) => 101 + index));
    expect(first.nextBefore).toBe(101);
    expect(first.messages[0]).toMatchObject({ author: "Мария", text: "сообщение 101" });

    const earlier = await actions.read(TARGET, { before: 70, limit: 20 });
    expect(earlier.messages.map((entry) => entry.id)).toEqual(Array.from({ length: 9 }, (_, index) => 61 + index));
    expect(earlier).toMatchObject({ nextBefore: null, note: expect.stringContaining("hides its history") });
  });

  it("stops reading a chat the bot was taken out of, and marks it; reads again once the bot is back", async () => {
    // Bitrix lets a bot read an open chat it is not in, and says nothing when the bot is removed.
    const { actions, client, linkRepository } = setup();
    client.chat.mockResolvedValueOnce({ dialogId: "chat5", id: 5, name: "Проект Альфа", role: "guest", type: "open" });

    await expect(actions.read(TARGET, {})).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect(client.messageContext).not.toHaveBeenCalled();
    expect(linkRepository.setBotMissing).toHaveBeenCalledWith("id-chat5", true);

    client.chat.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_BOT_NOT_IN_CHAT", "Бота «Осинара» нет в чате.", { isExpectedRefusal: true }));
    await expect(actions.read(TARGET, {})).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect(linkRepository.setBotMissing).toHaveBeenCalledTimes(2);

    const page = await actions.read({ ...TARGET, chat: { ...TARGET.chat, botMissingSince: new Date(0) } }, { limit: 5 });
    expect(page.messages).toHaveLength(5);
    expect(linkRepository.setBotMissing).toHaveBeenLastCalledWith("id-chat5", false);
  });

  it("keeps Bitrix's answer about the bot when the mark cannot be stored", async () => {
    const { actions, client, linkRepository } = setup();
    linkRepository.setBotMissing.mockRejectedValue(new Error("connection terminated"));

    client.chat.mockResolvedValueOnce({ dialogId: "chat5", id: 5, name: "Проект Альфа", role: "guest", type: "open" });
    await expect(actions.read(TARGET, {})).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    await expect(actions.read({ ...TARGET, chat: { ...TARGET.chat, botMissingSince: new Date(0) } }, { limit: 5 }))
      .resolves.toMatchObject({ chatTitle: "Проект Альфа" });
  });

  it("refuses a message of another chat, to read or to answer", async () => {
    const { actions, client } = setup();
    client.messageContext.mockImplementation(async () => ({ hasNextPage: false, hasPrevPage: false, messages: [message(300, 9)], users: [] }));

    await expect(actions.read(TARGET, { before: 300 })).rejects.toMatchObject({ code: "AGENT_BITRIX24_MESSAGE_NOT_IN_CHAT" });
    await expect(actions.send(TARGET, { replyTo: 300, text: "Ответ" }, SIGNATURE)).rejects.toMatchObject({ code: "AGENT_BITRIX24_MESSAGE_NOT_IN_CHAT" });
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("says when the chat hides messages from before the bot was added", async () => {
    const { actions, client } = setup();
    client.messageContext.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_CALL_FAILED", "Битрикс24 не выполнил запрос.", { details: { bitrixError: "MESSAGE_ACCESS_DENIED" } }));

    await expect(actions.read(TARGET, { before: 70 })).rejects.toMatchObject({ code: "AGENT_BITRIX24_MESSAGE_HIDDEN" });
  });

  it("cuts a page of long messages and leaves the rest for the next one", async () => {
    const { actions, client } = setup();
    client.messageContext.mockImplementationOnce(async () => ({
      hasNextPage: false, hasPrevPage: false, messages: [message(118, 5, "а".repeat(30_000)), message(119, 5, "б".repeat(30_000)), message(120, 5, "в".repeat(50_000))], users: [],
    }));

    const page = await actions.read(TARGET, {});

    expect(page.messages).toHaveLength(1);
    expect(page.messages[0]).toMatchObject({ id: 120, truncated: true });
    expect(page.nextBefore).toBe(120);
  });
});

describe("sending a message", () => {
  it("marks the chat when the bot is not in it, and refuses a text over the limit unsent", async () => {
    const { actions, client, linkRepository } = setup();
    client.sendMessage.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_BOT_NOT_IN_CHAT", "Бота «Осинара» нет в чате.", { isExpectedRefusal: true }));

    await expect(actions.send(TARGET, { text: "Привет" }, SIGNATURE)).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect(linkRepository.setBotMissing).toHaveBeenCalledWith("id-chat5", true);
    expect(linkRepository.recordWrite).toHaveBeenCalledWith("link-1", { delivered: false, errorCode: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });

    await expect(actions.send(TARGET, { text: "а".repeat(19_990) }, SIGNATURE)).rejects.toMatchObject({ code: "AGENT_BITRIX24_TEXT_TOO_LONG" });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("answers a message of its own chat and clears the mark once a write is delivered", async () => {
    const { actions, client, linkRepository } = setup();

    await expect(actions.send({ ...TARGET, chat: { ...TARGET.chat, botMissingSince: new Date(0) } }, { replyTo: 110, text: "Итоги" }, SIGNATURE))
      .resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 901 });
    expect(client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ replyId: 110 });
    expect(linkRepository.setBotMissing).toHaveBeenCalledWith("id-chat5", false);
  });

  it("keeps a delivered message delivered, and Bitrix's refusal a refusal, when recording it fails", async () => {
    const { actions, client, linkRepository } = setup();
    linkRepository.recordWrite.mockRejectedValue(new Error("connection terminated"));

    await expect(actions.send(TARGET, { text: "Итоги" }, SIGNATURE)).resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 901 });
    client.sendMessage.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_RATE_LIMITED", "Битрикс24 просит подождать.", { isExpectedRefusal: true }));
    await expect(actions.send(TARGET, { text: "Итоги" }, SIGNATURE)).rejects.toMatchObject({ code: "AGENT_BITRIX24_RATE_LIMITED" });
  });

  it("sends an unsigned message as it was written", async () => {
    const { actions, client } = setup();

    await expect(actions.send(TARGET, { text: "Итоги" }, null)).resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 901 });
    expect(client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Итоги" });
  });

  it("closes a daily archive: deletes the folder after the summary, and only what was there before it went", async () => {
    const { actions, client, files } = setup();
    const cleanup = { ctx: {} as never, path: "archive/2026-12-07", scope: "group" as const };
    // A file the next run saves while the summary is on its way is not deleted with it.
    client.sendMessage.mockImplementationOnce(async () => {
      files.list.mockResolvedValue([...FOLDER, "archive/2026-12-07/files/3-c.jpg"].map((path) => ({ byteSize: 400, path, updatedAt: new Date(0) })));
      return { messageId: 902 };
    });

    await expect(actions.send(TARGET, { replyTo: 110, text: "Итоги дня" }, SIGNATURE, cleanup))
      .resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 902, removed: 3 });
    expect(files.remove).toHaveBeenCalledWith({}, "group", FOLDER);
  });

  it("refuses a summary unsent when the folder to delete is not there, and keeps the folder when the summary is refused", async () => {
    const { actions, client, files } = setup();

    await expect(actions.send(TARGET, { text: "Итоги" }, SIGNATURE, { ctx: {} as never, path: "missing.pdf", scope: "group" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_PATH_INVALID" });
    expect(client.sendMessage).not.toHaveBeenCalled();

    client.sendMessage.mockRejectedValueOnce(new AppError("AGENT_BITRIX24_RATE_LIMITED", "Битрикс24 просит подождать.", { isExpectedRefusal: true }));
    await expect(actions.send(TARGET, { text: "Итоги" }, SIGNATURE, { ctx: {} as never, path: "archive/2026-12-07", scope: "group" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RATE_LIMITED" });
    expect(files.remove).not.toHaveBeenCalled();
  });
});
