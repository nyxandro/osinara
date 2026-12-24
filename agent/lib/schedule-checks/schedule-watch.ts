/**
 * How a schedule's check has gone, as the agent and the people read it (#638).
 *
 * Exports:
 * - `ScheduleWatch`: what is checked, how often, and what came of it.
 * - `StoredScheduleCheck`, `SCHEDULE_CHECK_JSON`: the check as a schedule's projection carries it — a JSON value next to
 *   the schedule's own columns, or null without a check.
 * - `scheduleWatch`: that value as a watch.
 * - `describeScheduleWatch`: the watch in the schedule's own clock, for the model; `describeWatchProgress`: without its text.
 */
import { localScheduledTime } from "../scheduling/local-time.js";
import type { ScheduleCheckKind } from "./schedule-check-contract.js";
import type { ScheduleCheckTrouble } from "./schedule-check-decision.js";

export interface ScheduleWatch {
  readonly condition: string;
  readonly everyMinutes: number;
  readonly kind: ScheduleCheckKind;
  readonly lastCheckedAt: Date | null;
  readonly lastFoundAt: Date | null;
  /** When the last look that came to an end was begun, whether it could see anything or not. */
  readonly lookedAt: Date | null;
  readonly quietChecks: number;
  /** Since when this very condition is looked for: what matched before that was shown when it was set. */
  readonly since: Date;
  readonly trouble: Pick<ScheduleCheckTrouble, "errorCode" | "kind" | "since" | "told"> | null;
}

/** Dates arrive as text: the value was built inside PostgreSQL. */
export interface StoredScheduleCheck {
  readonly condition: string;
  readonly interval_minutes: number;
  readonly kind: ScheduleCheckKind;
  readonly last_checked_at: string | null;
  readonly last_error_code: string | null;
  readonly last_found_at: string | null;
  readonly looked_at: string | null;
  readonly quiet_checks: number;
  readonly set_at: string;
  readonly trouble: ScheduleCheckTrouble["kind"] | null;
  readonly trouble_since: string | null;
  readonly trouble_told: boolean;
}

/** `schedule` is the name the statement gives `agent_schedules`; the position stays behind, for it is the check's own. */
export const SCHEDULE_CHECK_JSON = (schedule: string): string =>
  `(SELECT jsonb_build_object('kind', watched.kind, 'condition', watched.condition, 'interval_minutes', watched.interval_minutes,
      'quiet_checks', watched.quiet_checks, 'set_at', watched.set_at, 'last_checked_at', watched.last_checked_at, 'last_found_at', watched.last_found_at,
      'trouble', watched.trouble, 'trouble_since', watched.trouble_since, 'trouble_told', watched.trouble_told, 'last_error_code', watched.last_error_code,
      'looked_at', watched.looked_at)
     FROM agent_schedule_checks AS watched WHERE watched.schedule_id = ${schedule}.id)`;

export function scheduleWatch(stored: StoredScheduleCheck | null): ScheduleWatch | null {
  if (stored === null) return null;
  const date = (value: string | null) => value === null ? null : new Date(value);
  return {
    condition: stored.condition,
    everyMinutes: stored.interval_minutes,
    kind: stored.kind,
    lastCheckedAt: date(stored.last_checked_at),
    lastFoundAt: date(stored.last_found_at),
    lookedAt: date(stored.looked_at),
    quietChecks: stored.quiet_checks,
    since: new Date(stored.set_at),
    trouble: stored.trouble === null ? null : {
      errorCode: stored.last_error_code!, kind: stored.trouble, since: new Date(stored.trouble_since!), told: stored.trouble_told,
    },
  };
}

export interface DescribedScheduleWatch {
  readonly checksWithoutFindInRow: number;
  readonly everyMinutes: number;
  readonly lastCheckedLocal: string | null;
  readonly lastFoundLocal: string | null;
  readonly mail?: string;
  readonly notLookingSince?: { readonly errorCode: string; readonly reason: ScheduleCheckTrouble["kind"]; readonly sinceLocal: string };
  readonly script?: string;
  readonly sinceLocal: string;
}

/** How the check goes, without its text: for a block that stays in the history with every message. */
export function describeWatchProgress(watch: ScheduleWatch, timezone: string): Omit<DescribedScheduleWatch, "mail" | "script"> & { readonly looksFor: ScheduleCheckKind } {
  const { mail: _mail, script: _script, ...progress } = describeScheduleWatch(watch, timezone);
  return { ...progress, looksFor: watch.kind };
}

export function describeScheduleWatch(watch: ScheduleWatch, timezone: string): DescribedScheduleWatch {
  const local = (date: Date | null) => date === null ? null : localScheduledTime(date.toISOString(), timezone);
  return {
    ...(watch.kind === "mail" ? { mail: watch.condition } : { script: watch.condition }),
    checksWithoutFindInRow: watch.quietChecks,
    everyMinutes: watch.everyMinutes,
    lastCheckedLocal: local(watch.lastCheckedAt),
    lastFoundLocal: local(watch.lastFoundAt),
    sinceLocal: local(watch.since)!,
    ...(watch.trouble === null ? {} : {
      notLookingSince: { errorCode: watch.trouble.errorCode, reason: watch.trouble.kind, sinceLocal: local(watch.trouble.since)! },
    }),
  };
}
