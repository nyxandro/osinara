/**
 * A schedule's check as a mail search, over any connector that has the mailbox (#638).
 *
 * Constructs covered:
 * - A look hands the connector its own position and turns the letters into text for the run, cut to what the database holds
 *   with the full number kept; a check without a position starts from the present.
 * - A guest whose owner turned the mail tool off is not looked after, and a connector that is down leaves the check waiting.
 * - The first look refuses in words the model can act on, before anything is saved.
 */
import { describe, expect, it, vi } from "vitest";

import type { MailCheck } from "../../connectors/host/contract.js";
import { hasUnpairedSurrogate } from "../unicode-text.js";
import { SCHEDULE_CHECK_OUTPUT_MAX_LENGTH } from "./schedule-check-contract.js";
import { createMailCheckRunner, createMailCheckStart, type MailCheckProvider } from "./schedule-check-mail.js";
import { createCheckRight } from "./schedule-check-rights.js";

const PROFILE = { familyId: "family", scope: "personal", userId: "user" } as const;

function parts(overrides: { check?: Partial<MailCheck> | null; guest?: { active: boolean; disabledTools: string[] } | null; provider?: null } = {}) {
  const check: MailCheck = {
    look: vi.fn(async () => ({ kind: "quiet" as const, position: { at: 2 } })),
    refusal: () => null,
    start: vi.fn(async () => ({ kind: "ready" as const, latest: ["id 1"], matchesLastWeek: 1, onlyOwnLetters: false, position: { at: 1 } })),
    ...overrides.check,
  };
  const provider: MailCheckProvider | null = overrides.provider === null ? null : { check: overrides.check === null ? null : check, title: "Почта", tool: "read_mail" };
  const guest = overrides.guest ?? null;
  return {
    check,
    dependencies: {
      mayUse: createCheckRight(async () => guest === null ? null : { active: guest.active, disabledTools: new Set(guest.disabledTools) }), provider,
    },
  };
}

describe("a look into the mail", () => {
  it("gives the connector its own position back", async () => {
    const { check, dependencies } = parts();
    await expect(createMailCheckRunner(dependencies)(PROFILE, "from:a", { at: 1 })).resolves.toEqual({ kind: "quiet", position: { at: 2 } });
    expect(check.look).toHaveBeenCalledWith(PROFILE, "from:a", { at: 1 }, expect.any(AbortSignal));
  });

  it("starts a check without a position from the present, reporting nothing", async () => {
    const { check, dependencies } = parts();
    await expect(createMailCheckRunner(dependencies)(PROFILE, "from:a", null)).resolves.toEqual({ kind: "quiet", position: { at: 1 } });
    expect(check.look).not.toHaveBeenCalled();
  });

  it("names the letters and their full number, within what the database holds", async () => {
    const letters = Array.from({ length: 20 }, (_, index) => `id ${index}, subject: ${"🎁".repeat(400)}`);
    const { dependencies } = parts({ check: { look: async () => ({ kind: "found", letters, position: { at: 3 }, total: 45 }) } });
    const look = await createMailCheckRunner(dependencies)(PROFILE, "from:a", { at: 1 });
    expect(look).toMatchObject({ kind: "found", position: { at: 3 } });
    const output = look.kind === "found" ? look.output : "";
    expect(output.length).toBeLessThanOrEqual(SCHEDULE_CHECK_OUTPUT_MAX_LENGTH);
    const [head, ...lines] = output.split("\n");
    expect(head).toBe("new letters: 45");
    expect(lines.at(-1)).toBe(`and ${45 - (lines.length - 1)} more`);
    expect(hasUnpairedSurrogate(output)).toBe(false);
  });

  it.each<[string, Parameters<typeof parts>[0] & object, object]>([
    ["the owner turned the guest's mail tool off", { guest: { active: true, disabledTools: ["read_mail"] } }, { errorCode: "AGENT_SCHEDULE_CHECK_MAIL_TOOL_OFF", kind: "access_lost" }],
    ["the guest was closed", { guest: { active: false, disabledTools: [] } }, { errorCode: "AGENT_SCHEDULE_CHECK_MAIL_TOOL_OFF", kind: "access_lost" }],
    ["the connector is down", { check: null }, { errorCode: "AGENT_SCHEDULE_CHECK_MAIL_UNAVAILABLE", kind: "unavailable" }],
    ["no connector has mail", { provider: null }, { errorCode: "AGENT_SCHEDULE_CHECK_MAIL_UNAVAILABLE", kind: "unavailable" }],
    ["access is gone", { check: { look: async () => ({ code: "EXPIRED", kind: "access_lost" as const }) } }, { errorCode: "EXPIRED", kind: "access_lost" }],
  ])("looks nowhere when %s", async (_name, overrides, expected) => {
    const { check, dependencies } = parts(overrides);
    await expect(createMailCheckRunner(dependencies)(PROFILE, "from:a", { at: 1 })).resolves.toEqual(expected);
    if (overrides.check === undefined) expect(check.look).not.toHaveBeenCalled();
  });

  it("looks for a guest whose mail tool is on", async () => {
    const { check, dependencies } = parts({ guest: { active: true, disabledTools: ["bash"] } });
    await createMailCheckRunner(dependencies)(PROFILE, "from:a", { at: 1 });
    expect(check.look).toHaveBeenCalled();
  });
});

describe("the first look into the mail", () => {
  it("returns what is there already", async () => {
    await expect(createMailCheckStart(parts().dependencies)(PROFILE, "from:a")).resolves.toMatchObject({ latest: ["id 1"], matchesLastWeek: 1, position: { at: 1 } });
  });

  it.each([
    [{ provider: null }, "AGENT_SCHEDULE_CHECK_MAIL_UNAVAILABLE", "authorization"],
    [{ check: null }, "AGENT_SCHEDULE_CHECK_MAIL_UNAVAILABLE", "dependency"],
    [{ guest: { active: true, disabledTools: ["read_mail"] } }, "AGENT_SCHEDULE_CHECK_MAIL_TOOL_OFF", "authorization"],
    [{ check: { start: async () => ({ code: "EXPIRED", kind: "access_lost" as const }) } }, "EXPIRED", "authorization"],
    [{ check: { start: async () => ({ code: "DOWN", kind: "unavailable" as const }) } }, "DOWN", "dependency"],
  ])("refuses %# with what to do", async (overrides, code, category) => {
    await expect(createMailCheckStart(parts(overrides).dependencies)(PROFILE, "from:a"))
      .rejects.toMatchObject({ contract: { category, code, sideEffectStatus: "not_started" } });
  });

  it("says in the connector's own words why the mail cannot be read, when it has them", async () => {
    const { dependencies } = parts({ check: { start: async () => ({ code: "NO_MAILBOX", detail: "У аккаунта нет почты", kind: "access_lost" }) } });
    await expect(createMailCheckStart(dependencies)(PROFILE, "from:a")).rejects.toMatchObject({ contract: { reason: "У аккаунта нет почты" } });
  });
});
