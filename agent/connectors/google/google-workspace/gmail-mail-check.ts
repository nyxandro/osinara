/**
 * Whether new letters match a search, for a schedule's check (#638).
 *
 * Exports:
 * - `createGmailMailCheck`: the connector's `mailCheck` over a given account source and Gmail client.
 * - `gmailMailCheck`: the production one.
 *
 * Key constructs:
 * - A look searches a week further back than the last look that worked, and leaves out the letters already seen. Nothing
 *   promises that a letter shows in the search at once: Google may hold a suspicious one, a filter or a person may label it
 *   later. A search costs the same however far back it looks.
 * - The position holds the mailbox it belongs to. Another account connected in its place starts from its own present: ids
 *   and times of the former one mean nothing there.
 * - The time of a look is taken before the request, so a letter that comes during it belongs to the next one.
 * - Letters the person or the agent sent, and drafts, match a search by subject just as well and are never news: a task
 *   that answers in a thread would wake itself. A letter to oneself is both sent and received, and counts.
 * - The account is read without the profile's lock: a look shares nothing with the person's own command, and must neither
 *   wait for it nor hold it up.
 */
import { z } from "zod";

import { existingWorkspaceId } from "../../host/access.js";
import type { MailCheck, MailCheckFailure, MailCheckProfile } from "../../host/contract.js";
import { connectorLog } from "../../host/log.js";
import { isAppError, ModelFacingError } from "../../host/tools.js";
import { gmailCheckQueryRefusal } from "./gmail-check-query.js";
import { createGmailClient, GmailCallError, type GmailClient, type GmailLetter } from "./gmail-client.js";
import { googleAccountRepository } from "./google-account-repository.js";
import { GOOGLE_CONNECTOR_NAME } from "./google-integration-contract.js";
import { refreshGoogleAccessToken } from "./google-oauth-client.js";
import { requireGoogleOAuthEnvironment } from "./google-workspace-config.js";

const DAY_SECONDS = 86_400;
const OVERLAP_SECONDS = 7 * DAY_SECONDS;
/** A search that finds more in a week watches everything, not an event. */
const WEEK_MATCHES_MAX = 300;
/** After a long outage more may have come; the newest are listed first. */
const LOOK_MATCHES_MAX = 1_500;
const LETTERS_NAMED_MAX = 20;
const LATEST_LETTERS = 5;
/** Older matches to look through for a letter that came, past the ones the person sent. */
const OLDER_MATCHES = 25;
/** Letters asked about at once, and in one look: each costs a request, and a pile is told by its size. */
const PARALLEL_LETTERS = 5;
const LETTERS_READ_MAX = 60;

const ACCESS_LOST_CODES = new Set([
  "AGENT_GOOGLE_AUTH_EXPIRED", "AGENT_GOOGLE_SCOPE_MISSING", "AGENT_GOOGLE_WORKSPACE_ACCESS_DENIED",
]);
const UNAVAILABLE_CODES = new Set([
  "AGENT_GOOGLE_OAUTH_NETWORK_FAILED", "AGENT_GOOGLE_OAUTH_PROVIDER_FAILED", "AGENT_GOOGLE_OAUTH_RESPONSE_INVALID",
]);
const NOT_CONNECTED_CODE = "AGENT_GOOGLE_WORKSPACE_NOT_CONNECTED";
const MAIL_CLOSED_CODE = "AGENT_GMAIL_ACCESS_LOST";
const NO_MAILBOX_CODE = "AGENT_GMAIL_NO_MAILBOX";
const MAIL_SILENT_CODE = "AGENT_GMAIL_UNAVAILABLE";

const log = connectorLog(GOOGLE_CONNECTOR_NAME);

/** `seen` maps a letter's id to the second it was last listed: only one long gone from the search is forgotten. */
const positionSchema = z.object({
  account: z.string().min(1),
  lookedAt: z.number().int().positive(),
  seen: z.record(z.string(), z.number().int().positive()),
}).strict();
type Position = z.infer<typeof positionSchema>;

export interface GmailCheckAccount {
  readonly accessToken: string;
  /** Google's own id of the mailbox, the same after a reconnection. */
  readonly externalAccountId: string;
}

interface Dependencies {
  /** Null when no Google is connected in the profile. */
  readonly account: (profile: MailCheckProfile) => Promise<GmailCheckAccount | null>;
  readonly client: (accessToken: string, signal: AbortSignal) => GmailClient;
  readonly now: () => number;
}

function bounded(query: string, fromSecond: number): string {
  // Without the brackets a bound after `a OR b` would belong to `b` alone.
  return `(${query}) after:${fromSecond}`;
}

function isIncoming(letter: GmailLetter): boolean {
  if (letter.labels.has("DRAFT")) return false;
  return !letter.labels.has("SENT") || letter.labels.has("INBOX");
}

function named(letter: GmailLetter): string {
  return `id ${letter.id}, received ${letter.receivedAt.toISOString().replace(/\.\d+Z$/u, "Z")}, from ${letter.from || "(no sender)"}, subject: ${letter.subject || "(none)"}`;
}

/** Incoming letters among these ids, newest first as the search lists them, until enough are named. */
async function incoming(client: GmailClient, ids: readonly string[], limit: number): Promise<{ letters: GmailLetter[]; unread: number }> {
  const letters: GmailLetter[] = [];
  let read = 0;
  while (read < Math.min(ids.length, LETTERS_READ_MAX) && letters.length < limit) {
    const batch = ids.slice(read, Math.min(read + PARALLEL_LETTERS, LETTERS_READ_MAX));
    read += batch.length;
    const answers = await Promise.all(batch.map((id) => client.letter(id)));
    letters.push(...answers.filter((letter): letter is GmailLetter => letter !== null && isIncoming(letter)));
  }
  return { letters, unread: ids.length - read };
}

function seenAfter(previous: Position | null, listed: readonly string[], now: number): Record<string, number> {
  const kept = Object.entries(previous?.seen ?? {}).filter(([, listedAt]) => listedAt > now - OVERLAP_SECONDS);
  return { ...Object.fromEntries(kept), ...Object.fromEntries(listed.map((id) => [id, now])) };
}

function failureOf(error: unknown): MailCheckFailure | null {
  if (error instanceof GmailCallError) {
    log.warn("AGENT_GMAIL_CHECK_NOT_LOOKED", { reason: error.message });
    switch (error.kind) {
      case "auth": return { code: MAIL_CLOSED_CODE, kind: "access_lost" };
      case "no_mailbox": return { code: NO_MAILBOX_CODE, detail: "У подключённого аккаунта Google нет почтового ящика Gmail", kind: "access_lost" };
      default: return { code: MAIL_SILENT_CODE, kind: "unavailable" };
    }
  }
  if (!isAppError(error)) return null;
  if (ACCESS_LOST_CODES.has(error.code)) return { code: error.code, kind: "access_lost" };
  return UNAVAILABLE_CODES.has(error.code) ? { code: error.code, kind: "unavailable" } : null;
}

function tooBroad(): ModelFacingError {
  return new ModelFacingError({
    category: "input",
    code: "AGENT_GMAIL_CHECK_QUERY_TOO_BROAD",
    correction: "Уточните запрос отправителем, темой или словом из ожидаемого письма и повторите вызов.",
    field: "check.mail",
    reason: `Проверка не поставлена: под запрос подходит больше ${WEEK_MATCHES_MAX} писем за неделю, он будил бы вас без остановки`,
    retryable: true,
    sideEffectStatus: "not_started",
  });
}

export function createGmailMailCheck(dependencies: Dependencies): MailCheck {
  async function withMailbox<T>(
    profile: MailCheckProfile, signal: AbortSignal, use: (mailbox: { account: string; client: GmailClient }) => Promise<T>,
  ): Promise<MailCheckFailure | T> {
    try {
      const account = await dependencies.account(profile);
      if (account === null) return { code: NOT_CONNECTED_CODE, kind: "access_lost" };
      return await use({ account: account.externalAccountId, client: dependencies.client(account.accessToken, signal) });
    } catch (error) {
      const failure = failureOf(error);
      if (failure === null) throw error;
      return failure;
    }
  }

  const seconds = () => Math.floor(dependencies.now() / 1_000);

  return {
    refusal: gmailCheckQueryRefusal,

    start: async (profile, query, signal) => await withMailbox(profile, signal, async ({ account, client }) => {
      const now = seconds();
      const week = await client.search(bounded(query, now - OVERLAP_SECONDS), WEEK_MATCHES_MAX);
      if (week.more) throw tooBroad();
      const recent = await incoming(client, week.ids, LATEST_LETTERS);
      // Nothing in a week may mean a rare letter or a wrong search: an older match tells one from the other.
      const older = recent.letters.length > 0 ? null : (await client.search(query, OLDER_MATCHES)).ids;
      const letters = older === null ? recent.letters : (await incoming(client, older, LATEST_LETTERS)).letters;
      return {
        kind: "ready", latest: letters.slice(0, LATEST_LETTERS).map(named), matchesLastWeek: recent.letters.length + recent.unread,
        onlyOwnLetters: letters.length === 0 && (older?.length ?? 0) > 0,
        position: { account, lookedAt: now, seen: seenAfter(null, week.ids, now) },
      };
    }),

    look: async (profile, query, stored, signal) => await withMailbox(profile, signal, async ({ account, client }) => {
      const now = seconds();
      const previous = positionSchema.parse(stored);
      const sameMailbox = previous.account === account;
      const listed = await client.search(bounded(query, (sameMailbox ? previous.lookedAt : now) - OVERLAP_SECONDS), LOOK_MATCHES_MAX);
      const position = { account, lookedAt: now, seen: seenAfter(sameMailbox ? previous : null, listed.ids, now) };
      if (!sameMailbox) return { kind: "quiet", position };
      const fresh = listed.ids.filter((id) => previous.seen[id] === undefined);
      const { letters, unread } = await incoming(client, fresh, LETTERS_NAMED_MAX);
      const total = letters.length + unread;
      return total === 0 ? { kind: "quiet", position } : { kind: "found", letters: letters.map(named), position, total };
    }),
  };
}

export const gmailMailCheck: MailCheck = createGmailMailCheck({
  account: async (profile) => {
    const workspaceId = await existingWorkspaceId(profile);
    if (workspaceId === null) return null;
    const config = requireGoogleOAuthEnvironment();
    const account = await googleAccountRepository.getDefaultAccount({ ...profile, workspaceId }, config.encryptionKey);
    if (account === null) return null;
    return { accessToken: (await refreshGoogleAccessToken(config, account.refreshToken)).accessToken, externalAccountId: account.externalAccountId };
  },
  client: (accessToken, signal) => createGmailClient(accessToken, signal),
  now: () => Date.now(),
});
