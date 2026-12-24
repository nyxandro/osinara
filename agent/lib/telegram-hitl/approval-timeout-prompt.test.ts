/**
 * Expired approval presentation tests.
 *
 * Constructs covered:
 * - `timedOutPromptText`: states the timeout and that the action did not run.
 * - `createTimedOutPromptFinalizer`: surfaces a rejected Telegram edit as a stable failure.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { buildApprovalMessage } from "./approval-message.js";
import {
  createTimedOutPromptFinalizer,
  finalizeTimedOutPrompt,
  timedOutPromptEditBody,
  timedOutPromptText,
} from "./approval-timeout-prompt.js";
import type { TimedOutApprovalClaim } from "./approval-timeout.js";

const CLAIM: TimedOutApprovalClaim = {
  applicationSessionId: "app-session-1",
  auth: { attributes: {}, authenticator: "telegram", principalId: "user-1", principalType: "user" } as never,
  agentSessionId: "wrun_parked",
  id: "approval-1",
  leaseToken: "lease-1",
  promptText: "Подтвердите действие: исправить запись в памяти.",
  requestId: "aitxt-request-1",
  telegramChatId: "649624756",
  telegramMessageId: "2801",
  toolName: "manage_memory",
};

describe("timedOutPromptText", () => {
  it("keeps the original prompt and states that nothing was executed", () => {
    const text = timedOutPromptText(CLAIM.promptText);
    expect(text).toContain(CLAIM.promptText);
    expect(text).toContain("Время на подтверждение истекло.");
    expect(text).toContain("Действие не выполнено.");
  });

  it("does not keep promising an execution next to the expiry", () => {
    // Сквозная проверка исправляемого бага: реальное собранное окно, а не строка без последствия.
    const composed = buildApprovalMessage({
      actionLabel: "исправить запись в памяти",
      facts: ["Тип памяти: episode"],
    });
    expect(composed).toContain("будет выполнено один раз");

    const text = timedOutPromptText(composed);
    expect(text).not.toContain("будет выполнено один раз");
    expect(text).toContain("Действие не выполнено.");
    expect(text).toContain("Тип памяти: episode");
  });

  it("truncates an oversized prompt within the Telegram message limit", () => {
    const text = timedOutPromptText("я".repeat(6_000));
    expect(text.length).toBeLessThanOrEqual(4_096);
    expect(text).toContain("Действие не выполнено.");
  });
});

describe("createTimedOutPromptFinalizer", () => {
  it("clears the keyboard of the exact prompt message", async () => {
    const editMessage = vi.fn().mockResolvedValue({ ok: true });
    await createTimedOutPromptFinalizer(editMessage, async () => false)(CLAIM);
    expect(editMessage).toHaveBeenCalledWith({
      chat_id: "649624756",
      message_id: 2801,
      reply_markup: { inline_keyboard: [] },
      text: timedOutPromptText(CLAIM.promptText),
    });
  });

  it("keeps the card of a site off a prompt with several links (#635)", () => {
    const promptText = "Создать автоматизацию?\n\nПрочитай https://a.example/news и https://b.example/news";
    expect(timedOutPromptEditBody({ ...CLAIM, promptText })).toMatchObject({ link_preview_options: { is_disabled: true } });
    expect(timedOutPromptEditBody(CLAIM)).not.toHaveProperty("link_preview_options");
  });

  it("builds a Telegram payload that removes the stale buttons", () => {
    const body = timedOutPromptEditBody(CLAIM);
    expect(body.reply_markup).toEqual({ inline_keyboard: [] });
    expect(body.message_id).toBe(2801);
    expect(typeof body.message_id).toBe("number");
  });

  // The card stays as it was in a group the owner disconnected: nothing is written there (#465).
  it("leaves the card of a disconnected group untouched", async () => {
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const editMessage = vi.fn().mockResolvedValue({ ok: true });
    const disconnected = vi.fn(async () => true);

    await createTimedOutPromptFinalizer(editMessage, disconnected)({ ...CLAIM, telegramChatId: "-1001" });

    expect(disconnected).toHaveBeenCalledWith("-1001");
    expect(editMessage).not.toHaveBeenCalled();
    expect(JSON.parse(info.mock.calls[0]![0] as string)).toMatchObject({ code: "AGENT_GROUP_DISCONNECTED_PROMPT_LEFT" });
    info.mockRestore();
  });

  it("fails with a stable code when Telegram rejects the edit", async () => {
    const editMessage = vi.fn().mockResolvedValue({ ok: false });
    await expect(createTimedOutPromptFinalizer(editMessage, async () => false)(CLAIM)).rejects.toThrow(
      /AGENT_APPROVAL_TIMEOUT_PROMPT_EDIT_REJECTED/u,
    );
  });
});

describe("finalizeTimedOutPrompt", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  // The production binding must pass the bot token: the runtime's Telegram API has no environment fallback.
  it("edits the expired card through Telegram with the configured bot token", async () => {
    vi.stubEnv("TELEGRAM_BOT_TOKEN", "123:test-token");
    const fetchMock = vi.fn().mockResolvedValue(new Response('{"ok":true,"result":true}', { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(finalizeTimedOutPrompt(CLAIM)).resolves.toBeUndefined();

    expect(String(fetchMock.mock.calls[0]![0])).toBe("https://api.telegram.org/bot123:test-token/editMessageText");
  });
});
