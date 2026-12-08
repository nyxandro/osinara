/**
 * Telegram's news that the bot left or rejoined a group (#465).
 *
 * Constructs covered:
 * - Removal of the bot disconnects a connected external group, stops its work and tells the owner once.
 * - The bot added back to a disconnected group only tells the owner; the group stays disconnected.
 * - A repeated or older event, a private chat and a malformed event change nothing and tell no one.
 * - The bot added to a group that is not connected keeps it waiting for the owner and tells the owner once,
 *   naming who added it unless it was the owner; a stranger's group, old news and a group the bot left tell no one.
 * - Only the bot coming into a chat counts as added: its rights changing later tell no one.
 * - The bot leaving any group, connected or not, ends its waiting.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createBotMembershipHandler, type BotMembershipDependencies } from "./group-connection-membership.js";
import { groupWaitingNotice } from "./group-connection-telegram.js";

const GROUP = { familyId: "family-1", groupId: "group-1", telegramChatId: "-1001", title: "Внешняя группа" };

function event(status: string, overrides: Record<string, unknown> = {}) {
  return {
    chat: { id: -1001, title: "Внешняя группа", type: "supergroup" },
    date: 1_762_300_000,
    from: { first_name: "Admin", id: 202, is_bot: false },
    new_chat_member: { status, user: { first_name: "Osinara", id: 900, is_bot: true } },
    old_chat_member: { status: "member", user: { first_name: "Osinara", id: 900, is_bot: true } },
    ...overrides,
  };
}

function setup() {
  const dependencies = {
    ownerTelegramChatId: vi.fn(async (_familyId: string) => "101"),
    publishApiKeys: vi.fn(async () => undefined),
    forgetWaitingGroup: vi.fn(async (_input: { changedAt: Date; telegramChatId: string }) => undefined),
    recordBotMembership: vi.fn(async (_input: { changedAt: Date; member: boolean; telegramChatId: string }) =>
      ({ ...GROUP, change: "disconnected" }) as Awaited<ReturnType<BotMembershipDependencies["recordBotMembership"]>>),
    recordWaitingGroup: vi.fn(async (_input: Parameters<BotMembershipDependencies["recordWaitingGroup"]>[0]) =>
      ({ addedBy: null, familyId: "family-1", status: "waiting", title: "Внешняя группа" }) as Awaited<ReturnType<BotMembershipDependencies["recordWaitingGroup"]>>),
    sendToOwner: vi.fn(async (_chatId: string, _text: string) => undefined),
    stopSandboxes: vi.fn(async (_groupId: string) => undefined),
    syncCommands: vi.fn(async (_reason: string) => undefined),
  };
  const handler = createBotMembershipHandler(dependencies);
  // The follow-ups run in the background after Telegram's answer; the test waits for them.
  const handle = async (update: unknown) => {
    const background: Promise<unknown>[] = [];
    await handler(update, (work) => background.push(work));
    await Promise.all(background);
  };
  return { dependencies, handle };
}

afterEach(() => vi.restoreAllMocks());

describe("bot membership", () => {
  it.each(["kicked", "left"])("disconnects the group when the bot is %s and tells the owner", async (status) => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const { dependencies, handle } = setup();

    await handle(event(status));

    expect(dependencies.recordBotMembership).toHaveBeenCalledWith({
      changedAt: new Date(1_762_300_000_000), member: false, telegramChatId: "-1001",
    });
    expect(dependencies.publishApiKeys).toHaveBeenCalledTimes(1);
    expect(dependencies.stopSandboxes).toHaveBeenCalledWith("group-1");
    expect(dependencies.sendToOwner).toHaveBeenCalledTimes(1);
    expect(dependencies.sendToOwner.mock.calls[0]![0]).toBe("101");
    expect(dependencies.sendToOwner.mock.calls[0]![1]).toContain("Меня удалили из группы «Внешняя группа»");
    // The /me menu of a chat the bot left is taken down (#467).
    expect(dependencies.syncCommands).toHaveBeenCalledWith("bot_membership");
    // Removing the registration later must not list a chat the bot is no longer in as waiting.
    expect(dependencies.forgetWaitingGroup).toHaveBeenCalledWith({ changedAt: new Date(1_762_300_000_000), telegramChatId: "-1001" });
  });

  it("only tells the owner when the bot is added back to a disconnected group", async () => {
    const { dependencies, handle } = setup();
    dependencies.recordBotMembership.mockResolvedValue({ ...GROUP, change: "rejoined_while_disconnected" });

    await handle(event("member", { old_chat_member: { status: "left", user: { id: 900, is_bot: true } } }));

    expect(dependencies.recordBotMembership).toHaveBeenCalledWith(expect.objectContaining({ member: true }));
    expect(dependencies.stopSandboxes).not.toHaveBeenCalled();
    expect(dependencies.sendToOwner.mock.calls[0]![1]).toContain("Меня снова добавили в группу «Внешняя группа»");
  });

  it("tells no one when nothing changed", async () => {
    const { dependencies, handle } = setup();
    dependencies.recordBotMembership.mockResolvedValue({ change: "none" });

    await handle(event("kicked"));

    expect(dependencies.sendToOwner).not.toHaveBeenCalled();
    expect(dependencies.publishApiKeys).not.toHaveBeenCalled();
  });

  it.each([
    ["a private chat", event("kicked", { chat: { id: 101, type: "private" } })],
    ["an event without a status", event("kicked", { new_chat_member: {} })],
    ["an event without a date", event("kicked", { date: "yesterday" })],
    ["an event without the bot's previous status", event("kicked", { old_chat_member: undefined })],
  ])("ignores %s", async (_case, update) => {
    const { dependencies, handle } = setup();

    await handle(update);

    expect(dependencies.recordBotMembership).not.toHaveBeenCalled();
  });

  it("keeps the disconnection when telling the owner fails", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { dependencies, handle } = setup();
    dependencies.sendToOwner.mockRejectedValue(new Error("HTTP 502"));

    await handle(event("kicked"));

    expect(errors).toHaveBeenCalledWith(expect.stringContaining("AGENT_GROUP_CONNECTION_NOTICE_FAILED"));
  });

  describe("a group that is not connected", () => {
    it("waits for the owner, with what Telegram says of it, and tells the owner once", async () => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });

      await handle(event("member", { old_chat_member: { status: "left", user: { id: 900, is_bot: true } } }));

      expect(dependencies.recordWaitingGroup).toHaveBeenCalledWith({
        actorTelegramUserId: "202",
        changedAt: new Date(1_762_300_000_000),
        chatType: "supergroup",
        telegramChatId: "-1001",
        title: "Внешняя группа",
      });
      expect(dependencies.sendToOwner.mock.calls).toEqual([["101", groupWaitingNotice("Внешняя группа", null)]]);
      expect(dependencies.ownerTelegramChatId).toHaveBeenCalledWith("family-1");
    });

    it("names who added the bot when it was not the owner", async () => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });
      dependencies.recordWaitingGroup.mockResolvedValue({ addedBy: "Мария", familyId: "family-1", status: "waiting", title: "Внешняя группа" });

      await handle(event("member", { old_chat_member: { status: "left", user: { id: 900, is_bot: true } } }));

      expect(dependencies.sendToOwner.mock.calls).toEqual([["101", groupWaitingNotice("Внешняя группа", "Мария")]]);
    });

    it.each(["unknown_adder", "unchanged"] as const)("tells no one when the news is %s", async (status) => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });
      dependencies.recordWaitingGroup.mockResolvedValue({ status });

      await handle(event("member", { old_chat_member: { status: "left", user: { id: 900, is_bot: true } } }));

      expect(dependencies.sendToOwner).not.toHaveBeenCalled();
    });

    it("forgets the waiting group when the bot leaves it, and tells no one", async () => {
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });

      await handle(event("left"));

      expect(dependencies.forgetWaitingGroup).toHaveBeenCalledWith({ changedAt: new Date(1_762_300_000_000), telegramChatId: "-1001" });
      expect(dependencies.recordWaitingGroup).not.toHaveBeenCalled();
      expect(dependencies.sendToOwner).not.toHaveBeenCalled();
    });

    it("keeps nothing when Telegram names no one who added the bot, only the time of the news", async () => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });

      await handle(event("member", { from: undefined, old_chat_member: { status: "kicked", user: { id: 900, is_bot: true } } }));

      expect(dependencies.recordWaitingGroup).not.toHaveBeenCalled();
      expect(dependencies.forgetWaitingGroup).toHaveBeenCalledWith({ changedAt: new Date(1_762_300_000_000), telegramChatId: "-1001" });
      expect(dependencies.sendToOwner).not.toHaveBeenCalled();
    });

    it.each([
      ["made an administrator", "member", "administrator"],
      ["stripped of its administrator rights", "administrator", "member"],
    ])("tells no one when the bot already in the group is %s", async (_case, before, after) => {
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });

      await handle(event(after, { old_chat_member: { status: before, user: { id: 900, is_bot: true } } }));

      expect(dependencies.recordWaitingGroup).not.toHaveBeenCalled();
      expect(dependencies.forgetWaitingGroup).not.toHaveBeenCalled();
      expect(dependencies.sendToOwner).not.toHaveBeenCalled();
    });

    it("counts the bot let back into the group from restrictions as added", async () => {
      vi.spyOn(console, "info").mockImplementation(() => undefined);
      const { dependencies, handle } = setup();
      dependencies.recordBotMembership.mockResolvedValue({ change: "not_registered" });

      await handle(event("member", { old_chat_member: { is_member: false, status: "restricted", user: { id: 900, is_bot: true } } }));

      expect(dependencies.recordWaitingGroup).toHaveBeenCalledTimes(1);
    });
  });
});
