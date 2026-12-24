/**
 * Direct Gmail API v1 client for the mail check of a schedule (#638).
 *
 * Exports:
 * - `createGmailClient`: letter ids of a search and the envelope of one letter.
 * - `GmailCallError`: a Google refusal sorted by what the check does next.
 * - `GmailLetter`: the envelope — never the text: the check only says that a letter came.
 *
 * The check runs every few minutes in the background, so it calls Google over HTTPS instead of `gws`, which starts a
 * one-shot container per command. A search returns only ids and promises no order, so every page is read up to a bound.
 */
import { z } from "zod";

import { GOOGLE_PROVIDER_REQUEST_TIMEOUT_MILLISECONDS } from "./google-workspace-config.js";

const GMAIL_MESSAGES_API = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const PAGE_SIZE = 500;
const QUOTA_REASONS = new Set(["quotaExceeded", "rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"]);
const NO_MAILBOX_REASON = "failedPrecondition";
// The project's own setup, not the person's account: reconnecting would change nothing.
const PROJECT_REASONS = new Set(["accessNotConfigured", "SERVICE_DISABLED"]);

/**
 * `auth`: this account no longer lets its mail be read; `no_mailbox`: it is a Google account without Gmail; `rejected`: the
 * request itself is refused.
 */
export type GmailCallErrorKind = "auth" | "no_mailbox" | "not_found" | "rejected" | "transient";

export class GmailCallError extends Error {
  readonly kind: GmailCallErrorKind;

  constructor(kind: GmailCallErrorKind, providerStatus: number | null, reason: string | null) {
    super(`AGENT_GMAIL_CALL_FAILED: ${kind} (${providerStatus ?? "network"} ${reason ?? ""})`.trim());
    this.name = "GmailCallError";
    this.kind = kind;
  }
}

export interface GmailLetter {
  readonly from: string;
  readonly id: string;
  readonly labels: ReadonlySet<string>;
  readonly receivedAt: Date;
  readonly subject: string;
}

const listSchema = z.object({
  // A page without matches has no `messages`, and it may still name a next page.
  messages: z.array(z.object({ id: z.string().min(1) })).default([]),
  nextPageToken: z.string().min(1).optional(),
});

const letterSchema = z.object({
  id: z.string().min(1),
  internalDate: z.string().regex(/^\d+$/u),
  labelIds: z.array(z.string()).default([]),
  payload: z.object({ headers: z.array(z.object({ name: z.string(), value: z.string() })).default([]) }).default({ headers: [] }),
});

const refusalSchema = z.object({ error: z.object({ errors: z.array(z.object({ reason: z.string() })).min(1) }) });

function refusalReason(text: string): string | null {
  try {
    const parsed = refusalSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data.error.errors[0]!.reason.slice(0, 100) : null;
  } catch {
    // An error page instead of JSON names no reason; the status alone sorts it.
    return null;
  }
}

function sortRefusal(status: number, reason: string | null): GmailCallErrorKind {
  if (status === 429 || status >= 500) return "transient";
  if (status === 401) return "auth";
  if (status === 404) return "not_found";
  // A refusal that names no reason is an error page on the way, not Google's word about the account.
  if (status === 403) return reason === null || QUOTA_REASONS.has(reason) || PROJECT_REASONS.has(reason) ? "transient" : "auth";
  if (status === 400 && reason === NO_MAILBOX_REASON) return "no_mailbox";
  return "rejected";
}

/** A header may be folded over lines or hold control characters; these go into a list of one line per letter, and into the database. */
function oneLine(value: string): string {
  return value.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

export function createGmailClient(accessToken: string, signal: AbortSignal, fetchImplementation: typeof fetch = fetch) {
  async function get<T>(url: URL, schema: z.ZodType<T>): Promise<T> {
    let response: Response;
    let text: string;
    try {
      response = await fetchImplementation(url, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.any([signal, AbortSignal.timeout(GOOGLE_PROVIDER_REQUEST_TIMEOUT_MILLISECONDS)]),
      });
      // The timeout also covers reading the body.
      text = await response.text();
    } catch {
      // A lost or timed-out connection says nothing about the mail; the cause may hold the token or the search.
      throw new GmailCallError("transient", null, null);
    }
    if (!response.ok) {
      const reason = refusalReason(text);
      throw new GmailCallError(sortRefusal(response.status, reason), response.status, reason);
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      throw new GmailCallError("transient", response.status, "invalid_json");
    }
    const parsed = schema.safeParse(payload);
    if (!parsed.success) throw new GmailCallError("transient", response.status, "unexpected_shape");
    return parsed.data;
  }

  return {
    /** Ids of the letters a search finds, spam and trash aside; `more` when there are more than `limit`. */
    async search(query: string, limit: number): Promise<{ readonly ids: readonly string[]; readonly more: boolean }> {
      const ids: string[] = [];
      let pageToken: string | undefined;
      do {
        const url = new URL(GMAIL_MESSAGES_API);
        url.searchParams.set("q", query);
        url.searchParams.set("maxResults", String(Math.min(PAGE_SIZE, limit)));
        if (pageToken !== undefined) url.searchParams.set("pageToken", pageToken);
        const page = await get(url, listSchema);
        ids.push(...page.messages.map((message) => message.id));
        pageToken = page.nextPageToken;
      } while (pageToken !== undefined && ids.length < limit);
      return { ids: [...new Set(ids)].slice(0, limit), more: pageToken !== undefined || ids.length > limit };
    },

    /** The envelope of a letter; null when it is gone since the search. */
    async letter(id: string): Promise<GmailLetter | null> {
      const url = new URL(`${GMAIL_MESSAGES_API}/${encodeURIComponent(id)}`);
      url.searchParams.set("format", "metadata");
      for (const header of ["From", "Subject"]) url.searchParams.append("metadataHeaders", header);
      let letter: z.infer<typeof letterSchema>;
      try {
        letter = await get(url, letterSchema);
      } catch (error) {
        if (error instanceof GmailCallError && error.kind === "not_found") return null;
        throw error;
      }
      const header = (name: string) =>
        oneLine(letter.payload.headers.find((candidate) => candidate.name.toLowerCase() === name)?.value ?? "");
      return {
        from: header("from"),
        id: letter.id,
        labels: new Set(letter.labelIds),
        receivedAt: new Date(Number(letter.internalDate)),
        subject: header("subject"),
      };
    },
  };
}

export type GmailClient = ReturnType<typeof createGmailClient>;
