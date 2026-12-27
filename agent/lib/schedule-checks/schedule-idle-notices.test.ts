/**
 * The words of the server's question about a silent schedule (#638).
 *
 * Constructs covered:
 * - A scenario that runs for nothing, one the server looks for and one the agent turned off are told of differently, with
 *   buttons that fit; a server that could not look and useless finds are not called "nothing new".
 * - The date is the schedule's own, with the year once it is not this one; the number of runs reads as Russian.
 */
import { describe, expect, it, vi } from "vitest";

import { createIdleNotices, type IdleNotice, idleNoticeText } from "./schedule-idle-notices.js";

const LOOKS = { blindSince: null, foundUseless: false };
const NOW = new Date("2027-01-15T10:00:00Z");
const notice = (overrides: Partial<IdleNotice> = {}): IdleNotice => ({
  familyId: "family", groupTitle: null, kind: "ask", messageThreadId: null,
  recipient: { addresseeTelegramUserId: "101", chatId: "101", chatType: "private", groupId: null, ownerUserId: "user" },
  scheduleId: "s1", silentRuns: 14, silentSince: new Date("2027-01-02T22:30:00Z"), timezone: "Europe/Moscow", title: "Погода", watch: null, ...overrides,
});

describe("idleNoticeText", () => {
  it.each([
    [notice(), "Сценарий «Погода» с 3 января запускался 14 раз, и прислать было нечего. Он ещё нужен?"],
    [notice({ silentRuns: 202 }), "Сценарий «Погода» с 3 января запускался 202 раза, и прислать было нечего. Он ещё нужен?"],
    [notice({ silentRuns: 112 }), "Сценарий «Погода» с 3 января запускался 112 раз, и прислать было нечего. Он ещё нужен?"],
    [notice({ groupTitle: "Соседи" }), "Сценарий «Погода» в группе «Соседи» с 3 января запускался 14 раз, и прислать было нечего. Он ещё нужен?"],
    [notice({ silentSince: new Date("2026-11-30T10:00:00Z"), watch: LOOKS }), "«Погода»: с 30 ноября 2026 г. ничего нового не было. Следить дальше?"],
    [notice({ watch: { ...LOOKS, foundUseless: true } }), "«Погода»: с 3 января находки были, но не по делу. Следить дальше?"],
    [notice({ watch: { ...LOOKS, blindSince: new Date("2027-01-10T10:00:00Z") } }), "«Погода»: с 10 января я не вижу, за чем слежу, и могу что-то пропустить. Следить дальше?"],
    [notice({ kind: "paused", watch: LOOKS }), "Выключила «Погода»: с 3 января ничего полезного не было. Включить снова?"],
    [notice({ kind: "paused", watch: { ...LOOKS, blindSince: new Date("2027-01-10T10:00:00Z") } }), "Выключила «Погода»: с 10 января я не видела, за чем слежу. Включить снова?"],
  ])("%#", (input, text) => {
    expect(idleNoticeText(input, NOW)).toBe(text);
  });
});

describe("createIdleNotices", () => {
  it("offers to look more rarely only where each look costs a run", async () => {
    const deliver = vi.fn(async () => ({ delivered: 1, failed: 0 }));
    await createIdleNotices({ claim: async () => [notice(), notice({ watch: LOOKS }), notice({ kind: "paused" })], deliver })(NOW);
    expect(deliver.mock.calls.map(([sent]: unknown[]) => (sent as { buttons: string[] }).buttons)).toEqual([
      ["Оставить", "Проверять реже", "Выключить"], ["Следить дальше", "Выключить"], ["Включить снова", "Не нужно"],
    ]);
  });
});
