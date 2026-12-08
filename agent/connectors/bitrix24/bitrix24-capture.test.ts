/**
 * The webhook taken out of a private message.
 *
 * Constructs covered:
 * - Anyone but the owner in the private chat is refused and nothing is accepted.
 * - The owner's webhook goes to the registration with the message as its key; the outcome comes back as a notice
 *   in the chat's history, without a second one for a repeated delivery.
 * - Text sent along with the address is named as unseen; the address never appears in a notice.
 * - A failure of our own propagates to the core, which tells the person to send it again.
 */
import { describe, expect, it, vi } from "vitest";

import type { ConnectorCaller } from "../host/caller.js";
import type { ConnectorNotice } from "../host/chats.js";
import { AppError } from "../host/tools.js";
import { createBitrix24Capture } from "./bitrix24-capture.js";
import type { Bitrix24Outcome } from "./bitrix24-registration.js";

const TOKEN = "webhooksecret0123";
const ADDRESS = `https://Example.Bitrix24.ru/rest/1/${TOKEN}/`;
const OWNER: ConnectorCaller = { familyId: "family-1", presence: "live", role: "owner", userId: "owner-1", zone: "private" };

function setup(outcome: Bitrix24Outcome = { chatsToReAdd: [], kind: "connected", portal: "example.bitrix24.ru", renewed: false, replacedPortal: null }) {
  const notices: ConnectorNotice[] = [];
  const accept = vi.fn(async () => outcome);
  const capture = createBitrix24Capture({
    accept,
    deliver: async (notice) => {
      notices.push(notice);
    },
    now: () => new Date("2026-12-08T10:00:00Z"),
  });
  const take = (text: string, caller: ConnectorCaller = OWNER) => capture.take({ chatId: "42", messageId: "7", text }, caller);
  return { accept, notices, take };
}

describe("bitrix24 webhook capture", () => {
  it("refuses everyone but the owner and keeps nothing", async () => {
    for (const caller of [
      { ...OWNER, role: "member" as const, userId: "member-1" },
      { ...OWNER, role: "guest" as const, userId: "guest-1" },
    ]) {
      const { accept, notices, take } = setup();
      await take(ADDRESS, caller);

      expect(accept).not.toHaveBeenCalled();
      expect(notices).toHaveLength(1);
      expect(notices[0]).toMatchObject({
        kind: "bitrix24_connection",
        recipients: [{ chatId: "42", chatType: "private", ownerUserId: caller.userId }],
        scope: "personal",
      });
      expect(notices[0]!.text).toContain("AGENT_BITRIX24_OWNER_ONLY");
    }
  });

  it("hands the owner's webhook over with the message as its key and tells the outcome", async () => {
    const { accept, notices, take } = setup();
    await take(ADDRESS);

    expect(accept).toHaveBeenCalledWith({
      createdBy: "owner-1",
      familyId: "family-1",
      messageKey: "42:7",
      webhook: { host: "example.bitrix24.ru", token: TOKEN, userId: 1 },
    });
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({ familyId: "family-1", title: "Битрикс24" });
    expect(notices[0]!.text).toContain("example.bitrix24.ru");
    expect(notices[0]!.text).not.toContain("рядом с адресом");
  });

  it("says nothing on a second delivery of the same message", async () => {
    const { notices, take } = setup({ kind: "repeat" });
    await take(ADDRESS);

    expect(notices).toHaveLength(0);
  });

  it("names the text sent along with the address as unseen", async () => {
    const { notices, take } = setup();
    await take(`Вот вебхук ${ADDRESS} и ещё задача на завтра`);

    expect(notices[0]!.text).toContain("рядом с адресом");
  });

  it("tells every outcome without the address", async () => {
    const outcomes: Bitrix24Outcome[] = [
      { error: new AppError("AGENT_BITRIX24_WEBHOOK_SCOPE_TOO_WIDE", "Лишние права."), kind: "refused" },
      { error: new AppError("AGENT_BITRIX24_PORTAL_UNAVAILABLE", "Не отвечает."), kind: "pending", portal: "example.bitrix24.ru" },
      { activePortal: "example.bitrix24.ru", error: new AppError("AGENT_BITRIX24_PORTAL_UNAVAILABLE", "Не отвечает."), kind: "unchecked" },
      { chatsToReAdd: ["Проект"], kind: "connected", portal: "example.bitrix24.ru", renewed: true, replacedPortal: null },
      { chatsToReAdd: [], kind: "connected", portal: "example.bitrix24.ru", renewed: false, replacedPortal: "old.bitrix24.ru" },
    ];
    for (const outcome of outcomes) {
      const { notices, take } = setup(outcome);
      await take(`${ADDRESS} спасибо`);

      expect(notices).toHaveLength(1);
      expect(notices[0]!.text).not.toContain(TOKEN);
      if (outcome.kind === "refused" || outcome.kind === "pending" || outcome.kind === "unchecked") {
        expect(notices[0]!.text).toContain(outcome.error.code);
      }
      if (outcome.kind === "unchecked") expect(notices[0]!.text).toContain("ничего не изменено");
    }
  });

  it("lets a failure of its own reach the core", async () => {
    const notices: ConnectorNotice[] = [];
    const capture = createBitrix24Capture({
      accept: async () => {
        throw new Error("database is down");
      },
      deliver: async (notice) => {
        notices.push(notice);
      },
      now: () => new Date(),
    });

    await expect(capture.take({ chatId: "42", messageId: "7", text: ADDRESS }, OWNER)).rejects.toThrow("database is down");
    expect(notices).toHaveLength(0);
  });
});
