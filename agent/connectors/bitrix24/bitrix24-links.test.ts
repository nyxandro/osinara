/**
 * The links of external groups to the bot's chats.
 *
 * Constructs covered:
 * - A chat is found by a part of its title or by its number; a number the connector has not seen is asked of
 *   Bitrix, and an open chat without the bot is refused.
 * - Only a connected external group of the family is linked, and only with the titles the button showed.
 * - Linking again with the same rights changes nothing; linking to another chat replaces the link and says so.
 * - Rights only narrow without the button; a missing link is reported.
 */
import { describe, expect, it, vi } from "vitest";

import type { FamilyGroup } from "../host/access.js";
import { AppError } from "../host/tools.js";
import type { Bitrix24Chat, Bitrix24Link } from "./bitrix24-link-repository.js";
import { createBitrix24Links } from "./bitrix24-links.js";
import type { Bitrix24Connection } from "./bitrix24-repository.js";

vi.mock("./bitrix24-credentials.js", () => ({
  botOf: () => ({ id: 456, token: "bot-token" }),
  webhookOf: () => ({ host: "example.bitrix24.ru", token: "webhook-token", userId: 1 }),
}));

const CONNECTION = { familyId: "family-1", id: "connection-1", status: "active" } as Bitrix24Connection;

const EXTERNAL: FamilyGroup = { connected: true, groupId: "group-1", telegramChatId: "-100111", title: "Клиент  Альфа", type: "external" };

function chatRow(dialogId: string, title: string, botMissingSince: Date | null = null): Bitrix24Chat {
  return { botMissingSince, connectionId: CONNECTION.id, dialogId, id: `id-${dialogId}`, joinedAt: new Date(0), lastMessageId: 0, title };
}

function setup(options: { chats?: Bitrix24Chat[]; groups?: FamilyGroup[]; links?: Bitrix24Link[]; role?: string } = {}) {
  const chats = new Map((options.chats ?? [chatRow("chat5", "Проект Альфа"), chatRow("chat6", "Проект Бета")]).map((chat) => [chat.dialogId, chat]));
  const links = new Map((options.links ?? []).map((link) => [link.groupId, link]));
  const groups = options.groups ?? [EXTERNAL];
  const linkOf = (input: { canRead: boolean; canWrite: boolean; chatId: string; groupId: string }): Bitrix24Link => ({
    ...input, connectionId: CONNECTION.id, familyId: CONNECTION.familyId, id: `link-${input.groupId}`, lastWriteAt: null, lastWriteErrorCode: null,
  });
  const repository = {
    chat: vi.fn(async (_connectionId: string, dialogId: string) => chats.get(dialogId) ?? null),
    chats: vi.fn(async () => [...chats.values()]),
    linkOfGroup: vi.fn(async (groupId: string) => links.get(groupId) ?? null),
    links: vi.fn(async () => [...links.values()]),
    removeLink: vi.fn(async (_tx: unknown, input: { groupId: string }) => {
      const removed = links.get(input.groupId) ?? null;
      links.delete(input.groupId);
      return removed;
    }),
    saveChat: vi.fn(async (input: { dialogId: string; title: string }) => {
      const saved = chatRow(input.dialogId, input.title);
      chats.set(input.dialogId, saved);
      return saved;
    }),
    saveLink: vi.fn(async (_tx: unknown, input: { canRead: boolean; canWrite: boolean; chatId: string; groupId: string }) => {
      const saved = linkOf(input);
      links.set(input.groupId, saved);
      return saved;
    }),
    setRights: vi.fn(async (_tx: unknown, input: { canRead: boolean; canWrite: boolean; groupId: string }) => {
      const saved = { ...links.get(input.groupId)!, canRead: input.canRead, canWrite: input.canWrite };
      links.set(input.groupId, saved);
      return saved;
    }),
  };
  const client = {
    chat: vi.fn(async (_webhook: unknown, _bot: unknown, chat: { dialogId: string }) => {
      const known = chats.get(chat.dialogId);
      if (known === undefined && chat.dialogId !== "chat9") {
        throw new AppError("AGENT_BITRIX24_CALL_FAILED", "Битрикс24 не выполнил запрос.", { details: { bitrixError: "CHAT_NOT_FOUND" } });
      }
      return { dialogId: chat.dialogId, id: 9, name: known?.title ?? " Новый\nчат ", role: options.role ?? "member", type: "chat" };
    }),
  };
  const service = createBitrix24Links({
    client,
    groups: {
      activeGroup: async (groupId) => {
        const group = groups.find((candidate) => candidate.groupId === groupId && candidate.connected);
        return group === undefined ? null : { familyId: CONNECTION.familyId, telegramChatId: group.telegramChatId, title: group.title, type: group.type };
      },
      familyGroup: async (_familyId, telegramChatId) => groups.find((group) => group.telegramChatId === telegramChatId) ?? null,
    },
    links: repository,
    locked: async (_familyId, work) => await work({} as never),
    repository: { connection: async () => CONNECTION },
  });
  return { client, links, repository, service };
}

const LINK = {
  action: "link" as const, canRead: false, canWrite: true, chat: "chat5", chatTitle: "Проект Альфа", groupTitle: "Клиент Альфа", telegramChatId: "-100111",
};

describe("finding a chat of the bot", () => {
  it("finds chats by a part of the title, in any case", async () => {
    const { service } = setup();

    await expect(service.findChats(CONNECTION, "альфа")).resolves.toEqual([{ botInChat: true, chat: "chat5", title: "Проект Альфа" }]);
    await expect(service.findChats(CONNECTION, "ПРОЕКТ")).resolves.toHaveLength(2);
    await expect(service.findChats(CONNECTION, undefined)).resolves.toHaveLength(2);
    await expect(service.findChats(CONNECTION, "Гамма")).rejects.toMatchObject({ code: "AGENT_BITRIX24_CHAT_NOT_FOUND" });
  });

  it("asks Bitrix for a number it has not seen and keeps the chat", async () => {
    const { client, repository, service } = setup();

    await expect(service.findChats(CONNECTION, "chat9")).resolves.toEqual([{ botInChat: true, chat: "chat9", title: "Новый чат" }]);
    expect(repository.saveChat).toHaveBeenCalledWith({ connectionId: CONNECTION.id, dialogId: "chat9", title: "Новый чат" });
    await service.findChats(CONNECTION, "chat5");
    expect(client.chat).toHaveBeenCalledTimes(1);
    await expect(service.findChats(CONNECTION, "chat77")).rejects.toMatchObject({ code: "AGENT_BITRIX24_CHAT_NOT_FOUND" });
  });

  it("refuses an open chat the bot does not belong to", async () => {
    const { repository, service } = setup({ role: "guest" });

    await expect(service.findChats(CONNECTION, "chat9")).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect(repository.saveChat).not.toHaveBeenCalled();
  });

  it("asks Bitrix again for a chat the bot was missing from", async () => {
    const { client, service } = setup({ chats: [chatRow("chat5", "Проект Альфа", new Date(0))] });

    await expect(service.findChats(CONNECTION, "chat5")).resolves.toEqual([{ botInChat: true, chat: "chat5", title: "Проект Альфа" }]);
    expect(client.chat).toHaveBeenCalledTimes(1);
  });
});

describe("linking a group", () => {
  it("links a connected external group with the titles the button showed", async () => {
    const { links, service } = setup();

    await expect(service.link(CONNECTION, "owner-1", LINK)).resolves.toEqual({
      canRead: false, canWrite: true, changed: true, chat: "chat5", chatTitle: "Проект Альфа", group: "Клиент  Альфа",
    });
    expect(links.get("group-1")).toMatchObject({ canRead: false, canWrite: true, chatId: "id-chat5" });
  });

  it("refuses a family group, a group it does not know and a disconnected group", async () => {
    const cases: [FamilyGroup[], string][] = [
      [[{ ...EXTERNAL, type: "family_private" }], "AGENT_BITRIX24_GROUP_NOT_EXTERNAL"],
      [[], "AGENT_BITRIX24_GROUP_NOT_FOUND"],
      [[{ ...EXTERNAL, connected: false }], "AGENT_BITRIX24_GROUP_NOT_FOUND"],
    ];
    for (const [groups, code] of cases) {
      const { repository, service } = setup({ groups });
      await expect(service.link(CONNECTION, "owner-1", LINK)).rejects.toMatchObject({ code });
      expect(repository.saveLink).not.toHaveBeenCalled();
    }
  });

  it("links nothing when a title differs from the one on the button", async () => {
    for (const changed of [{ groupTitle: "Клиент Бета" }, { chatTitle: "Проект Бета" }]) {
      const { repository, service } = setup();
      await expect(service.link(CONNECTION, "owner-1", { ...LINK, ...changed })).rejects.toMatchObject({ code: "AGENT_BITRIX24_LINK_TITLES_CHANGED" });
      expect(repository.saveLink).not.toHaveBeenCalled();
    }
  });

  it("refuses a chat the bot was removed from", async () => {
    const { repository, service } = setup({ role: "guest" });

    await expect(service.link(CONNECTION, "owner-1", LINK)).rejects.toMatchObject({ code: "AGENT_BITRIX24_BOT_NOT_IN_CHAT" });
    expect(repository.saveLink).not.toHaveBeenCalled();
  });

  it("changes nothing on the same link again and names the chat a new link replaces", async () => {
    const same = { canRead: false, canWrite: true, chatId: "id-chat5", connectionId: CONNECTION.id, familyId: "family-1", groupId: "group-1", id: "link-1", lastWriteAt: null, lastWriteErrorCode: null };
    const again = setup({ links: [same] });
    await expect(again.service.link(CONNECTION, "owner-1", LINK)).resolves.toMatchObject({ changed: false });
    expect(again.repository.saveLink).not.toHaveBeenCalled();

    const other = setup({ links: [{ ...same, chatId: "id-chat6" }] });
    await expect(other.service.link(CONNECTION, "owner-1", LINK)).resolves.toMatchObject({ changed: true, replacedChat: "Проект Бета" });
  });

  it("refuses a link with no right", async () => {
    await expect(setup().service.link(CONNECTION, "owner-1", { ...LINK, canWrite: false }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RIGHTS_EMPTY" });
  });
});

describe("changing a link", () => {
  const LINKED = { canRead: true, canWrite: true, chatId: "id-chat5", connectionId: CONNECTION.id, familyId: "family-1", groupId: "group-1", id: "link-1", lastWriteAt: null, lastWriteErrorCode: null };

  it("narrows rights but never adds one", async () => {
    const { links, repository, service } = setup({ links: [{ ...LINKED, canRead: false }] });

    await expect(service.setRights("family-1", "owner-1", { canRead: true, canWrite: true, telegramChatId: "-100111" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RIGHTS_EXPANSION_NEEDS_LINK" });
    expect(repository.setRights).not.toHaveBeenCalled();

    const narrowing = setup({ links: [LINKED] });
    await expect(narrowing.service.setRights("family-1", "owner-1", { canRead: false, canWrite: true, telegramChatId: "-100111" }))
      .resolves.toEqual({ canRead: false, canWrite: true });
    expect(narrowing.links.get("group-1")).toMatchObject({ canRead: false, canWrite: true });
    expect(links.get("group-1")).toMatchObject({ canRead: false, canWrite: true });
  });

  it("says when the group has no link", async () => {
    const { service } = setup();

    await expect(service.setRights("family-1", "owner-1", { canRead: true, canWrite: false, telegramChatId: "-100111" }))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_LINK_NOT_FOUND" });
    await expect(service.unlink("family-1", "owner-1", "-100111")).rejects.toMatchObject({ code: "AGENT_BITRIX24_LINK_NOT_FOUND" });
    await expect(service.unlink("family-1", "owner-1", "-100999")).rejects.toMatchObject({ code: "AGENT_BITRIX24_GROUP_NOT_FOUND" });
  });

  it("unlinks the group", async () => {
    const { links, service } = setup({ links: [LINKED] });

    await expect(service.unlink("family-1", "owner-1", "-100111")).resolves.toEqual({ unlinked: true });
    expect(links.has("group-1")).toBe(false);
  });
});

describe("the connection's overview", () => {
  it("names the groups of the links and keeps a disconnected group's link without a title", async () => {
    const linked = { canRead: true, canWrite: false, chatId: "id-chat5", connectionId: CONNECTION.id, familyId: "family-1", lastWriteAt: null, lastWriteErrorCode: null };
    const { service } = setup({
      groups: [EXTERNAL, { ...EXTERNAL, connected: false, groupId: "group-2", telegramChatId: "-100222" }],
      links: [{ ...linked, groupId: "group-1", id: "link-1" }, { ...linked, groupId: "group-2", id: "link-2" }],
    });

    const overview = await service.overview(CONNECTION);

    expect(overview.chats).toHaveLength(2);
    expect(overview.links.map((link) => link.group)).toEqual([{ telegramChatId: "-100111", title: "Клиент  Альфа" }, null]);
    expect(overview.links[0]).toMatchObject({ canRead: true, canWrite: false, chat: "chat5", chatTitle: "Проект Альфа" });
  });
});
