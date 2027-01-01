/**
 * The welcome of a person just let in (#660).
 *
 * Constructs covered:
 * - Each role gets its own words; voice is promised only where speech is recognized; a returned member gets no first
 *   tasks and is not new.
 * - It goes out once, with buttons that wait for a tap; a failed send is reported and throws nothing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";

import { createWelcome, welcomeMessage } from "./welcome.js";

const NOW = new Date("2027-01-10T12:00:00Z");
const RECIPIENT = { familyId: "family-1", role: "member" as const, telegramUserId: "700", userId: "user-1" };

function setup(options: { claimed?: boolean; confirmed?: boolean; delivered?: number; guest?: boolean } = {}) {
  const repository = { claimWelcome: vi.fn().mockResolvedValue(options.claimed ?? true), welcomeConfirmed: vi.fn().mockResolvedValue(options.confirmed ?? true) };
  const deliver = vi.fn().mockResolvedValue({ delivered: options.delivered ?? 1, failed: 0 });
  const welcome = createWelcome({ deliver, isGuest: async () => options.guest ?? false, repository, voice: true });
  return { deliver, repository, welcome };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("welcome", () => {
  it("offers first tasks and tells each role whose memory there is", () => {
    for (const audience of ["guest", "member", "owner"] as const) {
      const { buttons, text } = welcomeMessage(audience, { voice: true });
      expect(buttons.length).toBe(audience === "owner" ? 5 : 4);
      expect(text).toContain("голосом");
    }
    expect(new Set(["guest", "member", "owner"].map((role) => welcomeMessage(role as "guest", { voice: true }).text)).size).toBe(3);
  });

  it("does not promise voice where speech is not recognized", () => {
    expect(welcomeMessage("guest", { voice: false }).text).not.toContain("голос");
  });

  it("sends one notice with buttons that wait for a tap", async () => {
    const run = setup({ guest: true });
    await expect(run.welcome(RECIPIENT, NOW)).resolves.toBe("delivered");
    expect(run.deliver).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      buttonsStay: true, kind: "welcome", scope: "personal", sourceId: "user-1", text: welcomeMessage("guest", { voice: true }).text,
      recipients: [{ addresseeTelegramUserId: "700", chatId: "700", chatType: "private", groupId: null, ownerUserId: "user-1" }],
    }));
  });

  it("sends nothing the second time", async () => {
    const run = setup({ claimed: false });
    await expect(run.welcome(RECIPIENT, NOW)).resolves.toBe("sent_before");
    expect(run.deliver).not.toHaveBeenCalled();
    await expect(setup({ claimed: false, confirmed: false }).welcome(RECIPIENT, NOW)).resolves.toBe("failed");
  });

  it("greets a returned member without first tasks and ends the acquaintance", async () => {
    const run = setup();
    await run.welcome({ ...RECIPIENT, returned: true }, NOW);
    expect(run.repository.claimWelcome).toHaveBeenCalledWith("user-1", NOW, { returned: true });
    expect(run.deliver.mock.calls[0]![0]).not.toHaveProperty("buttons");
  });

  it("reports a send Telegram did not confirm, and a broken one, without throwing", async () => {
    await expect(setup({ delivered: 0 }).welcome(RECIPIENT, NOW)).resolves.toBe("failed");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const run = setup();
    run.repository.claimWelcome.mockRejectedValue(new Error("database down"));
    await expect(run.welcome(RECIPIENT, NOW)).resolves.toBe("failed");
    expect(String(logged.mock.calls[0]![0])).toContain("AGENT_ACQUAINTANCE_WELCOME_FAILED");
  });
});
