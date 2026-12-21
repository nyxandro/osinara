/**
 * `manage_bitrix24`.
 *
 * Constructs covered:
 * - Only the owner in the private chat manages the connection; a scenario reads its state and changes nothing.
 * - Disconnecting waits for the owner's button; the state and a retry do not.
 * - A retry the portal still does not answer, or one that needs a new webhook, says so.
 * - Disconnecting says when the bot stayed in Bitrix24.
 * - Linking a group waits for the button; narrowing rights and unlinking do not; a scenario only lists chats.
 * - Chats and links need an active connection.
 * - The model sees one flat object, so the rights of a link come through as true and false, not as text.
 */
import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

import type { ConnectorCaller } from "../../host/caller.js";
import { AppError } from "../../host/tools.js";
import type { Bitrix24Connection } from "../bitrix24-repository.js";
import { createManageBitrix24 } from "./manage-bitrix24.js";
import { manageBitrix24Input } from "./manage-bitrix24-input.js";

const OWNER: ConnectorCaller = { familyId: "family-1", presence: "live", role: "owner", userId: "owner-1", zone: "private" };

const CONNECTION = {
  botId: 456,
  lastPollAt: new Date("2026-12-08T10:00:00Z"),
  lastPollErrorCode: null,
  portalHost: "example.bitrix24.ru",
  status: "active",
} as Bitrix24Connection;

function setup(caller: ConnectorCaller = OWNER, connection: Bitrix24Connection | null = CONNECTION) {
  const registration = {
    disconnect: vi.fn(async () => ({ botLeft: null as AppError | null, portal: "example.bitrix24.ru" })),
    retry: vi.fn(async () => ({ kind: "active" as const, portal: "example.bitrix24.ru" }) as Awaited<ReturnType<typeof import("../bitrix24-registration.js").bitrix24Registration.retry>>),
  };
  const links = {
    findChats: vi.fn(async () => [{ botInChat: true, chat: "chat5", title: "Проект Альфа" }]),
    link: vi.fn(async () => ({ changed: true })),
    overview: vi.fn(async () => ({ chats: [], links: [] })),
    setRights: vi.fn(async () => ({ canRead: false, canWrite: true })),
    unlink: vi.fn(async () => ({ unlinked: true })),
  };
  const tool = createManageBitrix24({
    callerOf: async () => caller,
    links: links as never,
    presenceOf: () => caller.presence,
    registration,
    repository: { connection: async () => connection },
  });
  const call = (input: Record<string, unknown>) => tool.execute(input as never, {} as never);
  const run = (action: "connect" | "disconnect" | "status") => call({ action });
  const approval = (input: string | Record<string, unknown>) =>
    tool.approval!({ session: {} as never, toolInput: typeof input === "string" ? { action: input } : input } as never);
  return { approval, call, links, registration, run };
}

const LINK = {
  action: "link", canRead: true, canWrite: false, chat: "chat5", chatTitle: "Проект Альфа", groupTitle: "Клиент Альфа", telegramChatId: "-100111",
};

describe("manage_bitrix24", () => {
  it("shows the connection's state", async () => {
    await expect(setup().run("status")).resolves.toEqual({
      botRegistered: true,
      connected: true,
      lastPollAt: "2026-12-08T10:00:00.000Z",
      lastPollErrorCode: null,
      portal: "example.bitrix24.ru",
      state: "active",
      chats: [],
      links: [],
    });
    await expect(setup(OWNER, null).run("status")).resolves.toEqual({ connected: false });
  });

  it("serves only the owner in the private chat", async () => {
    for (const caller of [{ ...OWNER, role: "member" as const }, { ...OWNER, zone: "family" as const }]) {
      await expect(setup(caller).run("status")).rejects.toMatchObject({ code: "AGENT_BITRIX24_OWNER_ONLY" });
    }
  });

  it.each(["scenario", "wakeup"] as const)("lets a %s read the state but change nothing", async (presence) => {
    const scenario = setup({ ...OWNER, presence });

    await expect(scenario.run("status")).resolves.toMatchObject({ connected: true });
    await expect(scenario.run("connect")).rejects.toMatchObject({ code: "AGENT_BITRIX24_CHANGE_NEEDS_OWNER" });
    await expect(scenario.run("disconnect")).rejects.toMatchObject({ code: "AGENT_BITRIX24_CHANGE_NEEDS_OWNER" });
    expect(scenario.registration.retry).not.toHaveBeenCalled();
    expect(scenario.registration.disconnect).not.toHaveBeenCalled();
    expect(scenario.approval("disconnect")).toMatchObject({ type: "denied" });
  });

  it("asks for the button only to disconnect", () => {
    const { approval } = setup();

    expect(approval("disconnect")).toBe("user-approval");
    expect(approval("connect")).toBe("not-applicable");
    expect(approval("status")).toBe("not-applicable");
  });

  it("says when a retry needs a new webhook or the portal is still silent", async () => {
    const waiting = setup();
    waiting.registration.retry.mockResolvedValueOnce(null).mockResolvedValueOnce({ kind: "webhook_needed", portal: "example.bitrix24.ru" });
    await expect(waiting.run("connect")).resolves.toMatchObject({ connected: false });
    await expect(waiting.run("connect")).resolves.toMatchObject({ connected: false });

    const silent = setup();
    const error = new AppError("AGENT_BITRIX24_PORTAL_UNAVAILABLE", "Битрикс24 сейчас не отвечает.");
    silent.registration.retry.mockResolvedValueOnce({ error, kind: "pending", portal: "example.bitrix24.ru" });
    await expect(silent.run("connect")).rejects.toBe(error);
  });

  it("says when the bot stayed in Bitrix24 after disconnecting", async () => {
    const { registration, run } = setup();
    registration.disconnect.mockResolvedValueOnce({
      botLeft: new AppError("AGENT_BITRIX24_WEBHOOK_INVALID", "Битрикс24 не принял вебхук."),
      portal: "example.bitrix24.ru",
    });

    const result = await run("disconnect");
    expect(result).toMatchObject({ botRemovedInBitrix: false, disconnected: true });
    expect((result as { note: string }).note).toContain("AGENT_BITRIX24_WEBHOOK_INVALID");

    registration.disconnect.mockResolvedValueOnce(null as never);
    await expect(run("disconnect")).rejects.toMatchObject({ code: "AGENT_BITRIX24_NOT_CONNECTED" });
  });

  it("does not claim the bot stayed or left when its registration was never confirmed", async () => {
    const { registration, run } = setup();
    registration.disconnect.mockResolvedValueOnce({
      botLeft: new AppError("AGENT_BITRIX24_BOT_STATE_UNKNOWN", "Портал не подтвердил регистрацию бота."),
      portal: "example.bitrix24.ru",
    });

    const result = await run("disconnect") as { botRemovedInBitrix: unknown; note: string };
    expect(result.botRemovedInBitrix).toBeNull();
    expect(result.note).toContain("AGENT_BITRIX24_BOT_STATE_UNKNOWN");
    expect(result.note).not.toContain("остался");
  });

  it("waits for the button to link a group, not to narrow or unlink", () => {
    const { approval } = setup();

    expect(approval(LINK)).toBe("user-approval");
    expect(approval({ ...LINK, canRead: false })).toBe("not-applicable");
    expect(approval({ action: "update_rights", canRead: false, canWrite: true, telegramChatId: "-100111" })).toBe("not-applicable");
    expect(approval({ action: "unlink", telegramChatId: "-100111" })).toBe("not-applicable");
    expect(approval({ action: "list_chats", query: "Альфа" })).toBe("not-applicable");
    expect(approval({ ...LINK, chat: "5" })).toBe("not-applicable");
  });

  // A wake-up acts in the person's task (#618), but connecting and linking stay the owner's own.
  it.each(["scenario", "wakeup"] as const)("lets a %s list chats but not change a link", async (presence) => {
    const scenario = setup({ ...OWNER, presence });

    await expect(scenario.call({ action: "list_chats" })).resolves.toMatchObject({ chats: [{ chat: "chat5" }] });
    expect(scenario.approval(LINK)).toMatchObject({ type: "denied" });
    for (const input of [LINK, { action: "update_rights", canRead: false, canWrite: true, telegramChatId: "-100111" }, { action: "unlink", telegramChatId: "-100111" }]) {
      await expect(scenario.call(input)).rejects.toMatchObject({ code: "AGENT_BITRIX24_CHANGE_NEEDS_OWNER" });
    }
    expect(scenario.links.link).not.toHaveBeenCalled();
    expect(scenario.links.setRights).not.toHaveBeenCalled();
    expect(scenario.links.unlink).not.toHaveBeenCalled();
  });

  it("links on behalf of the owner", async () => {
    const { call, links } = setup();

    await call(LINK);
    expect(links.link).toHaveBeenCalledWith(CONNECTION, "owner-1", LINK);
  });

  it("shows the model one flat object, so a link's rights come as true and false", async () => {
    const schema = await asSchema(manageBitrix24Input).jsonSchema;
    const link = { action: "link", canRead: false, canWrite: true, chat: "chat5", chatTitle: "Альфа", groupTitle: "Альфа", telegramChatId: "-1005" };

    expect(schema).toMatchObject({ properties: { canRead: { type: "boolean" }, canWrite: { type: "boolean" } }, type: "object" });
    expect(schema).not.toHaveProperty("oneOf");
    expect(manageBitrix24Input.parse(link)).toEqual(link);
    expect(manageBitrix24Input.safeParse({ ...link, canRead: "false" }).success).toBe(false);
    expect(manageBitrix24Input.safeParse({ action: "status", canRead: false }).success).toBe(false);
  });

  it("needs an active connection for chats and links", async () => {
    for (const connection of [null, { ...CONNECTION, status: "registering" } as Bitrix24Connection]) {
      const { call } = setup(OWNER, connection);
      await expect(call({ action: "list_chats" })).rejects.toMatchObject({ code: "AGENT_BITRIX24_NOT_CONNECTED" });
      await expect(call(LINK)).rejects.toMatchObject({ code: "AGENT_BITRIX24_NOT_CONNECTED" });
    }
  });
});
