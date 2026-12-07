/**
 * Messages of the reminder ↔ Google Calendar mirror to the person.
 *
 * Exports:
 * - `noticeText`: the words of each notice.
 * - `createCalendarMirrorNotices`: hands a notice to the core's delivery for the profile's chats.
 * - `productionCalendarMirrorNotices`: the same over the core's delivery and recipients.
 * - `NoticeDependencies`.
 *
 * A personal profile is told in its owner's private chat, the family profile in every family group
 * (`noticeRecipients` of the window). The core records each message as a proactive delivery, so the model
 * sees it in the chat's history and understands a reply such as «верни». A deleted calendar is offered back
 * with one button pressed by the profile's owner; the press reaches the model as the person's message.
 * The core logs a failed recipient once and does not retry it: the stop it reports is visible in the
 * connection status anyway, and a second attempt might repeat a delivered message.
 */
import { type ConnectorNotice, deliverNotice, type NoticeRecipient, noticeRecipients } from "../../connectors/host/chats.js";
import type { CalendarMirrorProfile } from "./calendar-mirror-contract.js";
import { calendarMirrorCalendarName } from "./calendar-mirror-config.js";
import type { CalendarMirrorNotice, MirrorNotices, UnsupportedEditReason } from "./calendar-mirror-cycle-context.js";
import { GOOGLE_CONNECTOR_NAME } from "../google-workspace/google-integration-contract.js";

const RESTORE_BUTTON_TEXT = "Вернуть календарь";
const DELIVERY_TITLE = "Google Календарь";
const EDIT_REASONS: Readonly<Record<UnsupportedEditReason, string>> = {
  all_day: "у напоминания должно быть время, а не весь день",
  instance: "одно повторение из серии я пока менять не умею",
  past: "это время уже прошло",
  recurrence: "такой повтор я пока не умею: только каждый день, неделю, месяц или год",
};

export interface NoticeDependencies {
  deliver(notice: ConnectorNotice): Promise<unknown>;
  recipients(profile: CalendarMirrorProfile): Promise<readonly NoticeRecipient[]>;
}

export function noticeText(profile: CalendarMirrorProfile, notice: CalendarMirrorNotice): string {
  const family = profile.scope === "family";
  const calendar = `«${calendarMirrorCalendarName(profile.scope)}»`;
  switch (notice.kind) {
    case "access_lost":
      return family
        ? "Не могу вести семейные напоминания в Google Календаре: доступ к семейному Google истёк или был отозван. Напоминания в Telegram приходят как обычно. Владелец семьи может подключить Google заново в этой группе. Код: AGENT_CALENDAR_MIRROR_ACCESS_LOST"
        : "Не могу вести напоминания в Google Календаре: доступ к Google истёк или был отозван. Напоминания в Telegram приходят как обычно. Чтобы вернуть календарь, напишите «подключи Google». Код: AGENT_CALENDAR_MIRROR_ACCESS_LOST";
    case "calendar_deleted":
      return `Календарь ${calendar} удалён в Google, и я больше его не веду. Напоминания в Telegram приходят как обычно. ` +
        (family
          ? `Если удалили случайно, владелец семьи может нажать «${RESTORE_BUTTON_TEXT}» или написать мне «верни календарь».`
          : `Если удалили случайно — нажмите «${RESTORE_BUTTON_TEXT}» или напишите мне «верни календарь».`) +
        " Код: AGENT_CALENDAR_MIRROR_CALENDAR_DELETED";
    case "calendar_refused":
      return `Google не дал создать календарь ${calendar}, поэтому напоминаний в Google Календаре не будет. Напоминания в Telegram приходят как обычно. Код: AGENT_CALENDAR_MIRROR_CALENDAR_REFUSED`;
    case "edit_unsupported":
      return `В календаре вы изменили «${notice.title}», но ${EDIT_REASONS[notice.reason]}. Вернул как было. Напишите мне, что поменять, — сделаю. Код: AGENT_CALENDAR_EDIT_UNSUPPORTED`;
    case "event_unsupported":
      return `Событие «${notice.title}» в календаре ${calendar} повторяется так, как я пока не умею, поэтому напоминание по нему не поставил. Простые повторы — каждый день, неделю, месяц или год. Код: AGENT_CALENDAR_EVENT_UNSUPPORTED`;
    case "settings_missing":
      return family
        ? "Чтобы присылать семейные напоминания из календаря, владельцу семьи нужно указать свой часовой пояс в личном чате со мной. Код: AGENT_NOTIFICATION_SETTINGS_REQUIRED"
        : "Чтобы присылать напоминания из календаря, мне нужен ваш часовой пояс. Напишите мне, например: «мой часовой пояс — Москва». Код: AGENT_NOTIFICATION_SETTINGS_REQUIRED";
  }
}

export function createCalendarMirrorNotices(dependencies: NoticeDependencies): MirrorNotices {
  return {
    async send(profile, notice, now) {
      await dependencies.deliver({
        connector: GOOGLE_CONNECTOR_NAME,
        familyId: profile.familyId,
        kind: "calendar_mirror_notice",
        now,
        recipients: await dependencies.recipients(profile),
        scope: profile.scope,
        sourceId: profile.workspaceId,
        text: noticeText(profile, notice),
        title: DELIVERY_TITLE,
        ...(notice.kind === "calendar_deleted" ? { button: RESTORE_BUTTON_TEXT } : {}),
      });
    },
  };
}

export const productionCalendarMirrorNotices = createCalendarMirrorNotices({
  deliver: deliverNotice,
  recipients: (profile) => noticeRecipients(profile),
});
