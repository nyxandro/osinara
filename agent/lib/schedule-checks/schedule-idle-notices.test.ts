/**
 * The words of the server's question about a silent schedule (#638).
 *
 * Constructs covered:
 * - A scenario that runs for nothing and one the server looks for are asked about differently, with buttons that fit.
 * - The date is the schedule's own, with the year once it is not this one; the number of runs reads as Russian.
 */
import { describe, expect, it, vi } from "vitest";

import { createIdleNotices, type IdleNotice, idleNoticeText } from "./schedule-idle-notices.js";

const NOW = new Date("2027-01-15T10:00:00Z");
const notice = (overrides: Partial<IdleNotice> = {}): IdleNotice => ({
  familyId: "family", groupTitle: null, messageThreadId: null,
  recipient: { addresseeTelegramUserId: "101", chatId: "101", chatType: "private", groupId: null, ownerUserId: "user" },
  scheduleId: "s1", serverLooks: false, silentRuns: 14, silentSince: new Date("2027-01-02T22:30:00Z"), timezone: "Europe/Moscow", title: "Погода", ...overrides,
});

describe("idleNoticeText", () => {
  it.each([
    [notice(), "Сценарий «Погода» с 3 января запускался 14 раз и ни разу ничего не прислал. Он ещё нужен?"],
    [notice({ silentRuns: 202 }), "Сценарий «Погода» с 3 января запускался 202 раза и ни разу ничего не прислал. Он ещё нужен?"],
    [notice({ silentRuns: 112 }), "Сценарий «Погода» с 3 января запускался 112 раз и ни разу ничего не прислал. Он ещё нужен?"],
    [notice({ groupTitle: "Соседи" }), "Сценарий «Погода» в группе «Соседи» с 3 января запускался 14 раз и ни разу ничего не прислал. Он ещё нужен?"],
    [notice({ serverLooks: true, silentSince: new Date("2026-11-30T10:00:00Z") }), "«Погода»: слежу с 30 ноября 2026 г., и пока ничего нового не было. Следить дальше?"],
  ])("%#", (input, text) => {
    expect(idleNoticeText(input, NOW)).toBe(text);
  });
});

describe("createIdleNotices", () => {
  it("offers to look more rarely only where each look costs a run", async () => {
    const deliver = vi.fn(async () => ({ delivered: 1, failed: 0 }));
    await createIdleNotices({ claim: async () => [notice(), notice({ serverLooks: true })], deliver })(NOW);
    expect(deliver.mock.calls.map(([sent]: unknown[]) => (sent as { buttons: string[] }).buttons)).toEqual([
      ["Оставить", "Проверять реже", "Выключить"], ["Следить дальше", "Выключить"],
    ]);
  });
});
