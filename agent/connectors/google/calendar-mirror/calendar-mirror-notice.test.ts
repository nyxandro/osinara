/**
 * Messages of the calendar mirror to the person.
 *
 * Constructs covered:
 * - A personal profile is told in its owner's private chat, the family one in every family group: the
 *   recipients the core finds for the profile get the notice.
 * - Each kind of stop or refused edit has its plain Russian text with a stable code.
 * - A deleted calendar is offered back with one button; no other notice carries one.
 * - The notice is handed to the core as the Google connector's `calendar_mirror_notice` of the profile's
 *   workspace, so the core records it in the chat's history. How the core sends, records and logs it is
 *   covered by `connector-notices.test.ts`.
 */
import { describe, expect, it } from "vitest";

import type { ConnectorNotice, NoticeRecipient } from "../../host/chats.js";
import type { CalendarMirrorProfile } from "./calendar-mirror-contract.js";
import { PROFILE } from "./calendar-mirror-fakes.test-support.js";
import { createCalendarMirrorNotices } from "./calendar-mirror-notice.js";

const NOW = new Date("2027-02-03T09:00:00Z");
const FAMILY: CalendarMirrorProfile = { ...PROFILE, ownerUserId: null, scope: "family", workspaceId: "workspace-family" };
const PRIVATE_CHAT: NoticeRecipient = { addresseeTelegramUserId: "111", chatId: "111", chatType: "private", groupId: null, ownerUserId: "user-1" };
const FAMILY_GROUPS: NoticeRecipient[] = [
  { addresseeTelegramUserId: "111", chatId: "-1001", chatType: "supergroup", groupId: "group-1", ownerUserId: null },
  { addresseeTelegramUserId: "111", chatId: "-1002", chatType: "supergroup", groupId: "group-2", ownerUserId: null },
];

function setup() {
  const delivered: ConnectorNotice[] = [];
  const asked: CalendarMirrorProfile[] = [];
  const notices = createCalendarMirrorNotices({
    async deliver(notice) {
      delivered.push(notice);
    },
    async recipients(profile) {
      asked.push(profile);
      return profile.scope === "personal" ? [PRIVATE_CHAT] : FAMILY_GROUPS;
    },
  });
  return { asked, delivered, notices };
}

describe("calendar mirror notices", () => {
  it("tells the owner of a personal profile in the private chat as the Google connector's notice", async () => {
    const run = setup();
    await run.notices.send(PROFILE, { kind: "access_lost" }, NOW);
    expect(run.asked).toEqual([PROFILE]);
    expect(run.delivered).toEqual([{
      connector: "google",
      familyId: "family-1",
      kind: "calendar_mirror_notice",
      now: NOW,
      recipients: [PRIVATE_CHAT],
      scope: "personal",
      sourceId: "workspace-1",
      text: "Не могу вести напоминания в Google Календаре: доступ к Google истёк или был отозван. Напоминания в Telegram приходят как обычно. Чтобы вернуть календарь, напишите «подключи Google». Код: AGENT_CALENDAR_MIRROR_ACCESS_LOST",
      title: "Google Календарь",
    }]);
  });

  it("tells every family group with the family wording", async () => {
    const run = setup();
    await run.notices.send(FAMILY, { kind: "access_lost" }, NOW);
    expect(run.delivered).toEqual([expect.objectContaining({ recipients: FAMILY_GROUPS, scope: "family", sourceId: "workspace-family" })]);
    expect(run.delivered[0]!.text).toContain("Владелец семьи может подключить Google заново в этой группе.");
  });

  it.each([
    [{ kind: "calendar_refused" as const }, "Google не дал создать календарь «Осинара — напоминания», поэтому напоминаний в Google Календаре не будет. Напоминания в Telegram приходят как обычно. Код: AGENT_CALENDAR_MIRROR_CALENDAR_REFUSED"],
    [{ kind: "edit_unsupported" as const, reason: "instance" as const, title: "Йога" }, "В календаре вы изменили «Йога», но одно повторение из серии я пока менять не умею. Вернул как было. Напишите мне, что поменять, — сделаю. Код: AGENT_CALENDAR_EDIT_UNSUPPORTED"],
    [{ kind: "edit_unsupported" as const, reason: "recurrence" as const, title: "Йога" }, "В календаре вы изменили «Йога», но такой повтор я пока не умею: только каждый день, неделю, месяц или год. Вернул как было. Напишите мне, что поменять, — сделаю. Код: AGENT_CALENDAR_EDIT_UNSUPPORTED"],
    [{ kind: "edit_unsupported" as const, reason: "all_day" as const, title: "Йога" }, "В календаре вы изменили «Йога», но у напоминания должно быть время, а не весь день. Вернул как было. Напишите мне, что поменять, — сделаю. Код: AGENT_CALENDAR_EDIT_UNSUPPORTED"],
    [{ kind: "edit_unsupported" as const, reason: "past" as const, title: "Йога" }, "В календаре вы изменили «Йога», но это время уже прошло. Вернул как было. Напишите мне, что поменять, — сделаю. Код: AGENT_CALENDAR_EDIT_UNSUPPORTED"],
    [{ kind: "event_unsupported" as const, title: "Йога" }, "Событие «Йога» в календаре «Осинара — напоминания» повторяется так, как я пока не умею, поэтому напоминание по нему не поставил. Простые повторы — каждый день, неделю, месяц или год. Код: AGENT_CALENDAR_EVENT_UNSUPPORTED"],
    [{ kind: "settings_missing" as const }, "Чтобы присылать напоминания из календаря, мне нужен ваш часовой пояс. Напишите мне, например: «мой часовой пояс — Москва». Код: AGENT_NOTIFICATION_SETTINGS_REQUIRED"],
  ])("words %o without a button", async (notice, text) => {
    const run = setup();
    await run.notices.send(PROFILE, notice, NOW);
    expect(run.delivered[0]!.text).toBe(text);
    expect(run.delivered[0]).not.toHaveProperty("buttons");
  });

  it("offers a deleted calendar back with one button", async () => {
    const run = setup();
    await run.notices.send(PROFILE, { kind: "calendar_deleted" }, NOW);
    expect(run.delivered[0]!.buttons).toEqual(["Вернуть календарь"]);
    expect(run.delivered[0]!.text).toContain("напишите мне «верни календарь»");
  });

  it("tells the family groups that the family owner may restore a deleted calendar", async () => {
    const run = setup();
    await run.notices.send(FAMILY, { kind: "calendar_deleted" }, NOW);
    expect(run.delivered[0]!.buttons).toEqual(["Вернуть календарь"]);
    expect(run.delivered[0]!.text).toContain("владелец семьи может нажать «Вернуть календарь»");
  });
});
