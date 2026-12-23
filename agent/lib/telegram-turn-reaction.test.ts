/**
 * The reaction of a finished Telegram turn.
 *
 * Constructs covered:
 * - A reaction that is the whole answer goes to the person's message, or to the one whose button they tapped.
 * - A reaction beside a delivered text is decoration: with no message to attach to, or on any failure, the
 *   turn stays answered.
 * - A wake-up answers no message, so its reaction is a silent turn.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const dependencies = vi.hoisted(() => ({ isWakeup: vi.fn(() => false), set: vi.fn(), silent: vi.fn() }));
vi.mock("./telegram-message-reaction.js", () => ({ setTelegramMessageReaction: dependencies.set }));
vi.mock("./telegram-silent-turn.js", () => ({ logTelegramSilentTurn: dependencies.silent }));
vi.mock("./conversation-wakeups/conversation-wakeup-events.js", () => ({ isConversationWakeupTurn: dependencies.isWakeup }));

import { REPLY_BUTTON_MESSAGE_ATTRIBUTE } from "./reply-buttons/reply-button-contract.js";
import { setTelegramTurnReaction } from "./telegram-turn-reaction.js";

const channel = { telegram: { chatId: "-1009" } } as never;

function context(attributes: Record<string, unknown>) {
  return { session: { auth: { current: { attributes }, initiator: null }, id: "wrun_1", turn: { id: "turn_1" } } } as never;
}

describe("setTelegramTurnReaction", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    dependencies.isWakeup.mockReturnValue(false);
    dependencies.set.mockResolvedValue("applied");
  });

  it("goes to the person's message", async () => {
    await setTelegramTurnReaction({ besideText: false, channel, ctx: context({ telegramMessageId: "42" }), emoji: "👍" });
    expect(dependencies.set).toHaveBeenCalledWith({ chatId: "-1009" }, "42", "👍");
  });

  it("goes to the message whose button was tapped", async () => {
    await setTelegramTurnReaction({
      besideText: false, channel, ctx: context({ [REPLY_BUTTON_MESSAGE_ATTRIBUTE]: "41", telegramMessageId: "42" }), emoji: "👍",
    });
    expect(dependencies.set).toHaveBeenCalledWith({ chatId: "-1009" }, "41", "👍");
  });

  it.each([
    ["a scheduled run", { scheduledRunId: "run-1", telegramMessageId: "42" }],
    ["a turn without a message", {}],
  ])("fails %s whose whole answer is a reaction, and only skips one beside a text", async (_case, attributes) => {
    await expect(setTelegramTurnReaction({ besideText: false, channel, ctx: context(attributes), emoji: "👍" }))
      .rejects.toThrowError(/AGENT_TELEGRAM_REACTION_TARGET_MISSING/u);
    await expect(setTelegramTurnReaction({ besideText: true, channel, ctx: context(attributes), emoji: "👍" }))
      .resolves.toBeUndefined();
    expect(dependencies.set).not.toHaveBeenCalled();
  });

  it("never fails a turn whose text has already been delivered", async () => {
    dependencies.set.mockRejectedValue(new Error("AGENT_GROUP_DISCONNECTED_SEND_BLOCKED: setMessageReaction"));
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(setTelegramTurnReaction({ besideText: true, channel, ctx: context({ telegramMessageId: "42" }), emoji: "👍" }))
      .resolves.toBeUndefined();
    expect(logged).toHaveBeenCalledWith(expect.stringContaining("AGENT_TELEGRAM_REACTION_DELIVERY_FAILED"));
    logged.mockRestore();
  });

  it("ends a wake-up whose whole answer is a reaction as a silent turn", async () => {
    dependencies.isWakeup.mockReturnValue(true);
    await setTelegramTurnReaction({ besideText: false, channel, ctx: context({ telegramMessageId: "42" }), emoji: "👍" });
    expect(dependencies.set).not.toHaveBeenCalled();
    expect(dependencies.silent).toHaveBeenCalledTimes(1);
  });
});
