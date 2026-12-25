/**
 * Agent schedule product and dispatcher limits.
 *
 * Exports:
 * - Content, list, recurrence, lease, and batch constants for scheduled agent runs.
 */
export const AGENT_SCHEDULE_TITLE_MAX_LENGTH = 120;
export const AGENT_SCHEDULE_USER_REQUEST_MAX_LENGTH = 2_000;
export const AGENT_SCHEDULE_PROMPT_MAX_LENGTH = 8_000;
export const AGENT_SCHEDULE_LIST_DEFAULT_LIMIT = 100;
export const AGENT_SCHEDULE_LIST_MAX_LIMIT = 100;
export const AGENT_SCHEDULE_DISPATCH_BATCH_SIZE = 10;
export const AGENT_SCHEDULE_DISPATCH_LEASE_MILLISECONDS = 10 * 60_000;
export const AGENT_SCHEDULE_DISPATCH_MAX_SAFE_ATTEMPTS = 3;
// «Now» may be named a little late, as in a group's reminders; a date further back is a mistake, usually in the year.
export const AGENT_SCHEDULE_MAX_BACKDATE_MILLISECONDS = 24 * 60 * 60_000;
export const AGENT_SCHEDULE_RECURRENCE_INTERVAL_MAX = 365;
export const AGENT_SCHEDULE_WEEKDAYS = [1, 2, 3, 4, 5, 6, 7] as const;
// Each wake-up is a full model call over the whole chat history and holds the chat while it runs. It was three until the
// list of the person's open matters took a place for good (#639); the four are shared, none is kept for the list.
export const AGENT_SCHEDULE_CONVERSATION_MAX_ACTIVE = 4;
// Caps the cost of one wake-up schedule: at most this many full model calls over the chat history. The owner set
// one hundred on 20.12.2026 (#618): a long task lasts weeks, and the agent extends its limit itself up to this cap.
export const AGENT_SCHEDULE_CONVERSATION_MAX_RUNS = 100;
// From a wake-up, its next check comes no sooner than this, as a monitor's check: a model that keeps waking itself
// "in a minute" would hold the chat and the model's hub.
export const AGENT_SCHEDULE_WAKEUP_MIN_INTERVAL_MILLISECONDS = 5 * 60_000;
// A conversation that waits for a person's approval answer is retried this long after it was found busy.
export const AGENT_SCHEDULE_CONVERSATION_DEFER_MILLISECONDS = 60_000;
// A wake-up turn must start within this window (its admission deadline); the chat is idle when it
// is created, so a turn that did not start by then is written off. It also bounds recovery after a crash.
export const AGENT_SCHEDULE_CONVERSATION_ADMISSION_MILLISECONDS = 5 * 60_000;
// Slack past the admission deadline before a turn that never started is written off.
export const AGENT_SCHEDULE_CONVERSATION_ADMISSION_MARGIN_MILLISECONDS = 30_000;
// A wake-up turn whose observer gave up has had its cancellation requested; one that still has not
// reported this long after is treated as lost, so its schedule can run again.
export const AGENT_SCHEDULE_CONVERSATION_TURN_LOST_MILLISECONDS = 60 * 60_000;
