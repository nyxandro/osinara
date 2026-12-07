/** How long a resend offer for a broken answer lives and how its notice and presses are paced (#589). */

/** A press after a day is refused: the question has usually moved on, and a scenario's session is gone. */
export const ANSWER_RESEND_OFFER_LIFETIME_HOURS = 24;
/** An expired offer is kept this long for diagnosis, then erased with the answer it holds. */
export const ANSWER_RESEND_RETENTION_AFTER_EXPIRY_HOURS = 24;
/** One notice send: a single request of 15 s at most. A lease older than this belongs to a process that died. */
export const ANSWER_RESEND_NOTICE_LEASE_SECONDS = 120;
/**
 * One resend holds the offer this long without a sign of life; the press renews it while the answer goes,
 * which may take minutes with files (up to 180 s per upload). A process that died stops renewing, and
 * the next press may take the offer a minute later instead of waiting for a fixed worst case.
 */
export const ANSWER_RESEND_PRESS_LEASE_SECONDS = 60;
/** How often a running resend renews its lease: three renewals fit in one lease. */
export const ANSWER_RESEND_PRESS_RENEW_MILLISECONDS = 20_000;
/** Telegram's rate limit is waited out only this long from the offer's creation, then the notice fails. */
export const ANSWER_RESEND_NOTICE_RATE_LIMIT_WINDOW_MINUTES = 10;
/** Notices sent per minute tick; a few broken answers a month leave no backlog. */
export const ANSWER_RESEND_NOTICE_BATCH = 20;
