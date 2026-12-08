/**
 * `manage_bitrix24`.
 *
 * Constructs covered:
 * - Only the owner in the private chat manages the connection; a scenario reads its state and changes nothing.
 * - Disconnecting waits for the owner's button; the state and a retry do not.
 * - A retry the portal still does not answer, or one that needs a new webhook, says so.
 * - Disconnecting says when the bot stayed in Bitrix24.
 */
import { describe, expect, it, vi } from "vitest";

import type { ConnectorCaller } from "../../host/caller.js";
import { AppError } from "../../host/tools.js";
import type { Bitrix24Connection } from "../bitrix24-repository.js";
import { createManageBitrix24 } from "./manage-bitrix24.js";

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
  const tool = createManageBitrix24({
    callerOf: async () => caller,
    presenceOf: () => caller.presence,
    registration,
    repository: { connection: async () => connection },
  });
  const run = (action: "connect" | "disconnect" | "status") => tool.execute({ action }, {} as never);
  const approval = (action: string) => tool.approval!({ session: {} as never, toolInput: { action } } as never);
  return { approval, registration, run };
}

describe("manage_bitrix24", () => {
  it("shows the connection's state", async () => {
    await expect(setup().run("status")).resolves.toEqual({
      botRegistered: true,
      connected: true,
      lastPollAt: "2026-12-08T10:00:00.000Z",
      lastPollErrorCode: null,
      portal: "example.bitrix24.ru",
      state: "active",
    });
    await expect(setup(OWNER, null).run("status")).resolves.toEqual({ connected: false });
  });

  it("serves only the owner in the private chat", async () => {
    for (const caller of [{ ...OWNER, role: "member" as const }, { ...OWNER, zone: "family" as const }]) {
      await expect(setup(caller).run("status")).rejects.toMatchObject({ code: "AGENT_BITRIX24_OWNER_ONLY" });
    }
  });

  it("lets a scenario read the state but change nothing", async () => {
    const scenario = setup({ ...OWNER, presence: "scenario" });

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
});
