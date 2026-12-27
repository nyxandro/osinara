/**
 * The server's own question about a schedule that has long brought the person nothing (#638).
 *
 * Exports:
 * - `idleNoticeText`: the words of the question.
 * - `claimIdleNotices`, `createIdleNotices`, `dispatchIdleNotices`: takes the questions due now and sends them.
 *
 * Key constructs:
 * - It stands in for the agent: a run that was to write to the person and stayed silent, and every scenario of an external
 *   group, where the question does not belong. A person learns of a schedule that runs for nothing whatever the model does.
 * - A personal schedule is asked about in its author's private chat, a family one in its own chat, an external group's in the
 *   owner's private chat. The answer, a pressed button included, comes to the agent as that person's message.
 * - An asked run that turned its schedule off and told nobody is told of here: the person goes on relying on it otherwise.
 * - The words say only what is known: a server that cannot look has not found "nothing", and useless finds are finds.
 * - The mark is taken off before the send: Telegram may have delivered a message whose answer was lost, and a question asked
 *   twice is worse than one that comes with the next review.
 */
import { database } from "../database.js";
import { connectorNotices, type NoticeRecipient } from "../proactive-deliveries/connector-notices.js";
import { REVIEW_HOURS } from "./idle-review.js";

const NOTICES_PER_CYCLE = 10;
/** Looking more rarely saves nothing where the server looks by itself. */
const BUTTONS = {
  paused: ["Включить снова", "Не нужно"], runs: ["Оставить", "Проверять реже", "Выключить"], serverLooks: ["Следить дальше", "Выключить"],
} as const;

export interface IdleNotice {
  readonly familyId: string;
  /** The external group the scenario writes to; null for a schedule of the person's own chat. */
  readonly groupTitle: string | null;
  /** `paused`: the agent turned the schedule off itself. */
  readonly kind: "ask" | "paused";
  readonly messageThreadId: string | null;
  readonly recipient: NoticeRecipient;
  readonly scheduleId: string;
  readonly silentRuns: number;
  readonly silentSince: Date;
  readonly timezone: string;
  readonly title: string;
  /** Set where the server looks by itself (`schedule-check-contract.ts`). */
  readonly watch: { readonly blindSince: Date | null; readonly foundUseless: boolean } | null;
}

function times(count: number): string {
  const [tens, units] = [count % 100, count % 10];
  return `${count} ${units >= 2 && units <= 4 && (tens < 12 || tens > 14) ? "раза" : "раз"}`;
}

function dayOf(at: Date, timezone: string, now: Date): string {
  const date = (options: Intl.DateTimeFormatOptions, moment: Date) => new Intl.DateTimeFormat("ru-RU", { ...options, timeZone: timezone }).format(moment);
  const thisYear = date({ year: "numeric" }, at) === date({ year: "numeric" }, now);
  return date({ day: "numeric", month: "long", ...(thisYear ? {} : { year: "numeric" }) }, at);
}

export function idleNoticeText(notice: Pick<IdleNotice, "groupTitle" | "kind" | "silentRuns" | "silentSince" | "timezone" | "title" | "watch">, now: Date): string {
  const from = dayOf(notice.silentSince, notice.timezone, now);
  const blindFrom = notice.watch?.blindSince == null ? null : dayOf(notice.watch.blindSince, notice.timezone, now);
  if (notice.kind === "paused") {
    return blindFrom === null
      ? `Выключила «${notice.title}»: с ${from} ничего полезного не было. Включить снова?`
      : `Выключила «${notice.title}»: с ${blindFrom} я не видела, за чем слежу. Включить снова?`;
  }
  if (notice.watch !== null) {
    if (blindFrom !== null) return `«${notice.title}»: с ${blindFrom} я не вижу, за чем слежу, и могу что-то пропустить. Следить дальше?`;
    return notice.watch.foundUseless
      ? `«${notice.title}»: с ${from} находки были, но не по делу. Следить дальше?`
      : `«${notice.title}»: с ${from} ничего нового не было. Следить дальше?`;
  }
  const where = notice.groupTitle === null ? "" : ` в группе «${notice.groupTitle}»`;
  return `Сценарий «${notice.title}»${where} с ${from} запускался ${times(notice.silentRuns)}, и прислать было нечего. Он ещё нужен?`;
}

interface DueRow {
  author_telegram_user_id: string; author_user_id: string; family_id: string; group_id: string | null; group_title: string | null;
  id: string; idle_notice: "ask" | "paused"; message_thread_id: string | null; owner_telegram_user_id: string | null; owner_user_id: string | null;
  scope: "family" | "group" | "personal"; silent_runs: number; silent_since: Date; telegram_chat_id: string;
  telegram_chat_type: "group" | "private" | "supergroup"; timezone: string; title: string;
  watch: { found: boolean; trouble_since: string | null } | null;
}

function recipientOf(row: DueRow): NoticeRecipient | null {
  if (row.scope === "family") {
    return { addresseeTelegramUserId: row.author_telegram_user_id, chatId: row.telegram_chat_id, chatType: row.telegram_chat_type, groupId: row.group_id, ownerUserId: null };
  }
  const [telegramUserId, userId] = row.scope === "personal"
    ? [row.author_telegram_user_id, row.author_user_id]
    : [row.owner_telegram_user_id, row.owner_user_id];
  if (telegramUserId === null || userId === null) return null;
  return { addresseeTelegramUserId: telegramUserId, chatId: telegramUserId, chatType: "private", groupId: null, ownerUserId: userId };
}

/** Takes the questions whose hour it is, each once. */
export async function claimIdleNotices(now: Date): Promise<IdleNotice[]> {
  const due = await database().query<DueRow>(
    `WITH due AS (
       SELECT schedule.id, schedule.idle_notice, author.telegram_user_id AS author_telegram_user_id, chat.title AS group_title,
              family_owner.user_id AS owner_user_id, family_owner.telegram_user_id AS owner_telegram_user_id
         FROM agent_schedules AS schedule
         JOIN family_memberships AS membership
           ON membership.family_id = schedule.family_id AND membership.user_id = schedule.author_user_id
         JOIN users AS author ON author.id = schedule.author_user_id
         LEFT JOIN telegram_groups AS chat ON chat.id = schedule.group_id
         LEFT JOIN LATERAL (
           SELECT held.user_id, holder.telegram_user_id FROM family_memberships AS held JOIN users AS holder ON holder.id = held.user_id
            WHERE held.family_id = schedule.family_id AND held.role = 'owner' ORDER BY held.created_at, held.user_id LIMIT 1
         ) AS family_owner ON true
        WHERE (schedule.idle_notice, schedule.status) IN (('ask', 'active'), ('paused', 'paused')) AND (chat.id IS NULL OR chat.disconnected_at IS NULL)
          AND extract(hour FROM $1::timestamptz AT TIME ZONE schedule.timezone) BETWEEN $2 AND $3
        ORDER BY schedule.idle_review_at, schedule.id
        LIMIT $4
        FOR UPDATE OF schedule SKIP LOCKED
     )
     UPDATE agent_schedules AS schedule SET idle_notice = NULL
       FROM due WHERE schedule.id = due.id
     RETURNING schedule.id::text, due.idle_notice, schedule.family_id::text, schedule.scope, schedule.title, schedule.timezone, schedule.silent_runs,
               schedule.silent_since, schedule.telegram_chat_id, schedule.telegram_chat_type, schedule.message_thread_id::text,
               schedule.group_id::text, schedule.author_user_id::text, due.author_telegram_user_id, due.group_title,
               due.owner_user_id::text, due.owner_telegram_user_id,
               -- One failed look is no blindness; and the finds are read from the runs, for a corrected search forgets its own.
               (SELECT jsonb_build_object('trouble_since', CASE WHEN watched.trouble_told THEN watched.trouble_since END, 'found', EXISTS (
                         SELECT 1 FROM agent_schedule_runs AS run WHERE run.schedule_id = schedule.id AND run.check_trigger = 'fired'
                            AND run.scheduled_for >= schedule.silent_since))
                  FROM agent_schedule_checks AS watched WHERE watched.schedule_id = schedule.id) AS watch`,
    [now, REVIEW_HOURS.from, REVIEW_HOURS.until - 1, NOTICES_PER_CYCLE],
  );
  return due.rows.flatMap((row) => {
    const recipient = recipientOf(row);
    if (recipient === null) {
      console.error(JSON.stringify({ code: "AGENT_SCHEDULE_IDLE_NOTICE_NO_RECIPIENT", scheduleId: row.id }));
      return [];
    }
    return [{
      familyId: row.family_id,
      groupTitle: row.scope === "group" ? row.group_title : null,
      kind: row.idle_notice,
      messageThreadId: row.scope === "family" ? row.message_thread_id : null,
      recipient,
      scheduleId: row.id,
      silentRuns: row.silent_runs,
      silentSince: row.silent_since,
      timezone: row.timezone,
      title: row.title,
      watch: row.watch === null ? null : {
        blindSince: row.watch.trouble_since === null ? null : new Date(row.watch.trouble_since), foundUseless: row.watch.found,
      },
    }];
  });
}

export function createIdleNotices(dependencies: { readonly claim: (now: Date) => Promise<IdleNotice[]>; readonly deliver: typeof connectorNotices.deliver }) {
  return async function dispatch(now = new Date()): Promise<number> {
    const due = await dependencies.claim(now);
    for (const notice of due) {
      // A failed send is logged by the delivery itself, and the next review asks again.
      await dependencies.deliver({
        buttons: notice.kind === "paused" ? BUTTONS.paused : notice.watch === null ? BUTTONS.runs : BUTTONS.serverLooks,
        connector: "schedules",
        familyId: notice.familyId,
        kind: "schedule_idle_notice",
        messageThreadId: notice.messageThreadId,
        now,
        recipients: [notice.recipient],
        scope: notice.recipient.groupId === null ? "personal" : "family",
        sourceId: notice.scheduleId,
        text: idleNoticeText(notice, now),
        title: notice.title,
      });
    }
    return due.length;
  };
}

export const dispatchIdleNotices = createIdleNotices({ claim: claimIdleNotices, deliver: connectorNotices.deliver });
