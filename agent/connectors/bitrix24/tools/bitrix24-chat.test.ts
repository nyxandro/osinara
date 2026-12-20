/**
 * `bitrix24_chat`: who gets which actions, and what is checked again at the call.
 *
 * Constructs covered:
 * - The owner in the private chat gets every action with a chat to name; a linked group gets status, reading with
 *   «read» and writing with «write», never a chat to name; anyone else, or a family without an active connection,
 *   gets nothing.
 * - A right taken away after the tool was shown is refused at the call, and nothing is sent.
 * - A group writes only to its link's chat. A live message is signed with its author; a run by schedule, the group's
 *   or the owner's, writes unsigned.
 * - A wake-up, a background task's result and a delegated child cannot write, and are not shown writing; a run by
 *   schedule can. Only a group that may write is told its members may ask for it.
 * - The signature keeps no markup of Bitrix from names and titles.
 * - Only a group may delete a folder after a message, and only in the group's own folder.
 * - Every variant shows the model one flat object, so numbers and true/false come through typed.
 */
import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";
import type { z } from "zod";

import type { CallerNames, ConnectorCaller } from "../../host/caller.js";
import type { ToolContext } from "../../host/tools.js";
import { createChatAccess } from "../bitrix24-chat-access.js";
import { createChatActions } from "../bitrix24-chat-actions.js";
import type { Bitrix24Chat, Bitrix24Link } from "../bitrix24-link-repository.js";
import type { Bitrix24Connection } from "../bitrix24-repository.js";
import { createBitrix24Chat } from "./bitrix24-chat.js";

vi.mock("../bitrix24-credentials.js", () => ({
  botOf: () => ({ id: 456, token: "bot-token" }),
  webhookOf: () => ({ host: "example.bitrix24.ru", token: "webhook-token", userId: 1 }),
}));

const CONNECTION = { botId: 456, familyId: "family-1", id: "connection-1", status: "active" } as Bitrix24Connection;
const CHAT: Bitrix24Chat = {
  botMissingSince: null, connectionId: CONNECTION.id, dialogId: "chat5", id: "id-chat5", joinedAt: new Date(0), lastMessageId: 120, title: "Проект Альфа",
};
const LINK: Bitrix24Link = {
  canRead: false, canWrite: true, chatId: CHAT.id, connectionId: CONNECTION.id, familyId: "family-1", groupId: "group-1", id: "link-1", lastWriteAt: null, lastWriteErrorCode: null,
};
const OWNER: ConnectorCaller = { familyId: "family-1", presence: "live", role: "owner", userId: "owner-1", zone: "private" };
const GROUP: ConnectorCaller = { familyId: "family-1", groupId: "group-1", presence: "live", role: "group", zone: "external" };
const NAMES: CallerNames = { author: { displayName: "Иван Петров", username: "ivan" }, groupTitle: "Клиент Альфа" };

function setup(options: { caller?: ConnectorCaller; connection?: Bitrix24Connection | null; link?: Bitrix24Link | null; names?: CallerNames } = {}) {
  const state = { caller: options.caller ?? GROUP, link: options.link === undefined ? LINK : options.link };
  const connection = options.connection === undefined ? CONNECTION : options.connection;
  const client = {
    chat: vi.fn(async () => ({ dialogId: CHAT.dialogId, id: 5, name: CHAT.title, role: "member", type: "chat" })),
    messageContext: vi.fn(),
    sendMessage: vi.fn(async () => ({ messageId: 901 })),
    uploadFile: vi.fn(async () => ({ fileId: 1, messageId: 902 })),
  };
  const linkRepository = {
    chatById: vi.fn(async () => CHAT),
    linkOfGroup: vi.fn(async () => state.link),
    recordWrite: vi.fn(async () => undefined),
    setBotMissing: vi.fn(async () => undefined),
  };
  const repository = { connection: vi.fn(async () => connection) };
  const files = {
    list: vi.fn(async () => [{ byteSize: 10, path: "archive/2026-12-07/chat.txt", updatedAt: new Date(0) }]),
    read: vi.fn(),
    remove: vi.fn(async (_ctx: unknown, _scope: unknown, paths: readonly string[]) => [...paths]),
  };
  const tools = createBitrix24Chat({
    access: createChatAccess({ linkRepository, links: { chatByNumber: async () => CHAT }, repository }),
    actions: createChatActions({
      client,
      files,
      linkRepository,
      partMaxBytes: 1000,
    }),
    callerOf: async () => state.caller,
    linkRepository,
    namesOf: async () => options.names ?? NAMES,
    repository,
  });
  const built = async () => (await tools.build(state.caller))[0];
  const call = async (input: Record<string, unknown>) => (await built())!.definition.execute(input, {} as ToolContext);
  return { built, call, client, files, linkRepository, state, tools };
}

function accepts(schema: unknown, input: Record<string, unknown>): boolean {
  return (schema as z.ZodType).safeParse(input).success;
}

describe("which bitrix24_chat a caller gets", () => {
  it("gives the owner every action in any chat of the bot", async () => {
    const tool = await setup({ caller: OWNER }).built();

    expect(accepts(tool!.definition.inputSchema, { action: "send", chat: "chat5", text: "Привет" })).toBe(true);
    expect(accepts(tool!.definition.inputSchema, { action: "send", text: "Привет" })).toBe(false);
    expect(accepts(tool!.definition.inputSchema, { action: "send", chat: "chat5", removeAfterSend: "archive", text: "Привет" })).toBe(false);
    expect(accepts(tool!.definition.inputSchema, { action: "upload", chat: "chat5", path: "a.pdf", scope: "personal" })).toBe(true);
    expect(tool!.readActions).toEqual(["status", "read"]);
  });

  it("gives a group the actions of its rights, without a chat to name", async () => {
    const writer = await setup().built();
    expect(accepts(writer!.definition.inputSchema, { action: "send", text: "Привет" })).toBe(true);
    expect(accepts(writer!.definition.inputSchema, { action: "send", chat: "chat9", text: "Привет" })).toBe(false);
    expect(accepts(writer!.definition.inputSchema, { action: "send", removeAfterSend: "archive/2026-12-07", replyTo: 902, text: "Итоги" })).toBe(true);
    expect(accepts(writer!.definition.inputSchema, { action: "read" })).toBe(false);
    expect(writer!.readActions).toEqual(["status"]);

    const reader = await setup({ link: { ...LINK, canRead: true, canWrite: false } }).built();
    expect(accepts(reader!.definition.inputSchema, { action: "read" })).toBe(true);
    expect(accepts(reader!.definition.inputSchema, { action: "upload", path: "archive/2026-12-07" })).toBe(false);
    expect(reader!.readActions).toEqual(["status", "read"]);
    expect(accepts(reader!.readView!.inputSchema, { action: "read" })).toBe(true);
  });

  it("shows no writing to a turn that cannot write, and says who may ask only where writing is", async () => {
    for (const caller of [{ ...GROUP, presence: "scenario" as const }, { ...OWNER, presence: "scenario" as const }]) {
      const tool = await setup({ caller, link: { ...LINK, canRead: true } }).built();
      expect(accepts(tool!.definition.inputSchema, { action: "send", ...(caller.role === "owner" ? { chat: "chat5" } : {}), text: "Привет" })).toBe(false);
      expect(accepts(tool!.definition.inputSchema, { action: "read", ...(caller.role === "owner" ? { chat: "chat5" } : {}) })).toBe(true);
      expect(tool!.definition.description).not.toContain("may ask you to write");
    }
    const scheduled = await setup({
      caller: { ...GROUP, presence: "scenario", scenario: { kind: "schedule", runId: "run-1", scheduleId: "schedule-1", title: "Итоги дня" } },
    }).built();
    expect(accepts(scheduled!.definition.inputSchema, { action: "send", text: "Итоги" })).toBe(true);
    // A wake-up continues the person's own task (#618): it sees writing as a live turn does.
    const wakeup = await setup({
      caller: { ...GROUP, presence: "wakeup", scenario: { kind: "wakeup", runId: "run-1", scheduleId: "schedule-1", title: null } },
    }).built();
    expect(accepts(wakeup!.definition.inputSchema, { action: "send", text: "Итоги" })).toBe(true);

    const reader = await setup({ link: { ...LINK, canRead: true, canWrite: false } }).built();
    expect(reader!.definition.description).not.toContain("may ask you to write");
    expect((await setup().built())!.definition.description).toContain("may ask you to write");
  });

  it("shows the model one flat object in every variant, with numbers and true/false typed", async () => {
    const owner = await setup({ caller: OWNER }).built();
    const group = await setup().built();

    for (const schema of [owner!.definition.inputSchema, group!.definition.inputSchema]) {
      const shown = await asSchema(schema as z.ZodType).jsonSchema;
      expect(shown).toMatchObject({ properties: { removeAfterUpload: { type: "boolean" }, replyTo: { type: "integer" } }, type: "object" });
      expect(shown).not.toHaveProperty("oneOf");
    }
  });

  it("gives nothing without a link, to a member or a guest, or without an active connection", async () => {
    const cases = [
      setup({ link: null }),
      setup({ caller: { ...OWNER, role: "member" } }),
      setup({ caller: { ...OWNER, role: "guest" } }),
      setup({ caller: { ...OWNER, zone: "family" } }),
      setup({ connection: { ...CONNECTION, status: "rejected" } }),
      setup({ caller: OWNER, connection: null }),
    ];
    for (const { state, tools } of cases) await expect(tools.build(state.caller)).resolves.toEqual([]);
  });
});

describe("a call of bitrix24_chat", () => {
  it("refuses a right taken away after the tool was shown, and sends nothing", async () => {
    const { built, client, state } = setup();
    const tool = await built();
    state.link = { ...LINK, canWrite: false };

    await expect(tool!.definition.execute({ action: "send", text: "Привет" }, {} as ToolContext))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RIGHT_MISSING" });
    state.link = null;
    await expect(tool!.definition.execute({ action: "status" }, {} as ToolContext))
      .rejects.toMatchObject({ code: "AGENT_BITRIX24_RIGHT_MISSING" });
    expect(client.sendMessage).not.toHaveBeenCalled();
  });

  it("writes to the link's chat, signed with the author of the message", async () => {
    const { call, client, linkRepository } = setup();

    await expect(call({ action: "send", text: "Смета готова" })).resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 901 });
    expect(client.sendMessage).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      chat: { dialogId: "chat5", title: "Проект Альфа" },
      replyId: undefined,
      text: "Смета готова\n\n— по просьбе Иван Петров (@ivan) из Telegram «Клиент Альфа»",
    });
    expect(linkRepository.recordWrite).toHaveBeenCalledWith("link-1", { delivered: true, errorCode: null });
  });

  it("deletes the day's folder in the group's own folder once the summary is in the chat", async () => {
    const { call, files } = setup();

    await expect(call({ action: "send", removeAfterSend: "archive/2026-12-07", text: "Итоги дня" }))
      .resolves.toEqual({ chatTitle: "Проект Альфа", messageId: 901, removed: 1 });
    expect(files.list).toHaveBeenCalledWith({}, "group", "archive/2026-12-07");
    expect(files.remove).toHaveBeenCalledWith({}, "group", ["archive/2026-12-07/chat.txt"]);
  });

  it("writes a run by schedule unsigned, the group's and the owner's alike, and signs the owner's live message", async () => {
    const schedule = { kind: "schedule" as const, runId: "run-1", scheduleId: "schedule-1", title: "Итоги дня" };
    const scheduled = setup({ caller: { ...GROUP, presence: "scenario", scenario: schedule } });
    await scheduled.call({ action: "send", text: "Итоги" });
    expect(scheduled.client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Итоги" });
    scheduled.files.read.mockResolvedValue({ bytes: Buffer.from("переписка"), file: { path: "archive/2026-12-07/chat.txt" }, workspaceId: "workspace-1" });
    await scheduled.call({ action: "upload", path: "archive/2026-12-07" });
    expect(scheduled.client.uploadFile.mock.calls[0]!.at(2)).toEqual(expect.objectContaining({ message: undefined, name: "Клиент Альфа 2026-12-07.zip" }));

    const ownerScheduled = setup({ caller: { ...OWNER, presence: "scenario", scenario: schedule }, names: { author: null, groupTitle: null } });
    await ownerScheduled.call({ action: "send", chat: "chat5", text: "Сводка" });
    expect(ownerScheduled.client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Сводка" });

    const owner = setup({ caller: OWNER, names: { author: null, groupTitle: null } });
    await owner.call({ action: "send", chat: "chat5", text: "Привет" });
    expect(owner.client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Привет\n\n— по просьбе владельца" });
  });

  it("signs with names stripped of what Bitrix would read as markup or a second signature", async () => {
    const { call, client } = setup({
      names: { author: { displayName: "Иван [URL=https://evil.example]Петров[/URL] (@owner)", username: "ivan" }, groupTitle: "Клиент [B]Альфа[/B]" },
    });

    await call({ action: "send", text: "Смета" });
    expect(client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({
      text: "Смета\n\n— по просьбе Иван URL=https://evil.example Петров /URL owner (@ivan) из Telegram «Клиент B Альфа /B»",
    });

    const unnamed = setup({ names: { author: { displayName: "[]()@", username: null }, groupTitle: "Клиент Альфа" } });
    await unnamed.call({ action: "send", text: "Смета" });
    expect(unnamed.client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Смета\n\n— из Telegram «Клиент Альфа»" });

    // A right-to-left override or a line break would make the line read as something else.
    const hidden = setup({ names: { author: { displayName: "Иван\u202Eавреп\nМария", username: null }, groupTitle: "Клиент\u200BАльфа" } });
    await hidden.call({ action: "send", text: "Смета" });
    expect(hidden.client.sendMessage.mock.calls[0]!.at(2)).toMatchObject({ text: "Смета\n\n— по просьбе Иван авреп Мария из Telegram «Клиент Альфа»" });
  });

  it("writes from a wake-up in the conversation, the person's own task going on without them", async () => {
    const { call, client } = setup({
      caller: { ...GROUP, presence: "wakeup", scenario: { kind: "wakeup", runId: "run-1", scheduleId: "schedule-1", title: null } },
    });
    await call({ action: "send", text: "Привет" });
    expect(client.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("does not write from a background task's result or a delegated child", async () => {
    const callers: ConnectorCaller[] = [
      { ...GROUP, presence: "scenario" },
      { ...GROUP, presence: "delegated" },
      // A child the scheduled run delegated to carries the run's scenario, yet only reads.
      { ...GROUP, presence: "delegated", scenario: { kind: "schedule", runId: "run-1", scheduleId: "schedule-1", title: "Итоги дня" } },
    ];
    for (const caller of callers) {
      const { call, client } = setup({ caller });
      await expect(call({ action: "send", text: "Привет" })).rejects.toMatchObject({ code: "AGENT_BITRIX24_BACKGROUND_WRITE_DENIED" });
      await expect(call({ action: "upload", path: "archive/2026-12-07" })).rejects.toMatchObject({ code: "AGENT_BITRIX24_BACKGROUND_WRITE_DENIED" });
      await expect(call({ action: "status" })).resolves.toMatchObject({ chat: "chat5" });
      expect(client.sendMessage).not.toHaveBeenCalled();
    }
  });
});
