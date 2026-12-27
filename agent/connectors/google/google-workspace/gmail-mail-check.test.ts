/**
 * Whether new letters match a schedule's search (#638), over a mailbox kept in memory.
 *
 * Constructs covered:
 * - The first look marks what is there as seen and shows the latest; a search too broad to watch is refused.
 * - A new letter is found once its position is kept, and found again while it is not.
 * - Own letters and drafts are never news, a letter to oneself is; a pile is named up to a bound and counted in full.
 * - Another account connected in the profile starts from its present.
 * - Lost access and an unanswering Google are told apart, and neither is "nothing new".
 * - Property: whatever comes, in whatever order the letters become visible and however long Google was down, every incoming
 *   letter of the search is told exactly once.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import type { JsonObject } from "../../../runtime/json.js";
import { AppError } from "../../host/tools.js";
import { GmailCallError, type GmailClient, type GmailLetter } from "./gmail-client.js";
import { createGmailMailCheck } from "./gmail-mail-check.js";

const START = Date.parse("2026-12-24T09:00:00Z");
const MINUTE = 60_000;
const PROFILE = { familyId: "family", scope: "personal", userId: "user" } as const;
const QUERY = "from:a.example OR from:b.example";

type StoredLetter = { labels?: string[]; receivedAt: number; visibleFrom?: number };

function mailbox(options: { account?: () => Promise<{ accessToken: string; externalAccountId: string } | null> } = {}) {
  let now = START;
  const letters = new Map<string, StoredLetter>();
  const searches: string[] = [];
  let failure: Error | null = null;
  const client: GmailClient = {
    async letter(id) {
      const stored = letters.get(id);
      if (stored === undefined) return null;
      return {
        from: "Магазин <help@a.example>", id, labels: new Set(stored.labels ?? ["INBOX"]), receivedAt: new Date(stored.receivedAt), subject: `Письмо ${id}`,
      } satisfies GmailLetter;
    },
    async search(query, limit) {
      if (failure !== null) throw failure;
      searches.push(query);
      const bound = /^\((.*)\) after:(\d+)$/u.exec(query);
      const from = bound === null ? 0 : Number(bound[2]) * 1_000;
      const ids = [...letters].filter(([, stored]) => stored.receivedAt >= from && (stored.visibleFrom ?? stored.receivedAt) <= now)
        .sort(([, a], [, b]) => b.receivedAt - a.receivedAt).map(([id]) => id);
      return { ids: ids.slice(0, limit), more: ids.length > limit };
    },
  };
  const check = createGmailMailCheck({
    account: options.account ?? (async () => ({ accessToken: "token", externalAccountId: "account-1" })), client: () => client, now: () => now,
  });
  const signal = new AbortController().signal;
  return {
    arrive: (id: string, letter: Partial<StoredLetter> = {}) => letters.set(id, { receivedAt: now, ...letter }),
    fail: (error: Error | null) => { failure = error; },
    look: (position: JsonObject) => check.look(PROFILE, QUERY, position, signal),
    pass: (milliseconds: number) => { now += milliseconds; },
    remove: (id: string) => letters.delete(id),
    searches,
    start: () => check.start(PROFILE, QUERY, signal),
  };
}

async function started(box: ReturnType<typeof mailbox>): Promise<JsonObject> {
  const result = await box.start();
  if (result.kind !== "ready") throw new Error(`not ready: ${JSON.stringify(result)}`);
  return result.position;
}

describe("gmail mail check", () => {
  it("shows what matches already and never reports it as new", async () => {
    const box = mailbox();
    box.arrive("old", { receivedAt: START - MINUTE });
    const result = await box.start();
    expect(result).toMatchObject({ kind: "ready", latest: [expect.stringMatching(/^id old, received 2026-12-24T08:59:00Z, from Магазин.*Письмо old$/u)], matchesLastWeek: 1 });
    box.pass(5 * MINUTE);
    await expect(box.look((result as { position: JsonObject }).position)).resolves.toMatchObject({ kind: "quiet" });
    // The server's bound holds for both halves of an OR.
    expect(box.searches[0]).toBe(`(${QUERY}) after:${(START - 7 * 24 * 60 * MINUTE) / 1_000}`);
  });

  it("shows an older match when the last week has none, to tell a rare letter from a wrong search", async () => {
    const box = mailbox();
    box.arrive("ancient", { receivedAt: START - 60 * 24 * 60 * MINUTE });
    await expect(box.start()).resolves.toMatchObject({ latest: [expect.stringContaining("id ancient")], matchesLastWeek: 0 });
  });

  it("does not call a search wrong when only the person's own letter matches yet", async () => {
    const box = mailbox();
    box.arrive("sent", { labels: ["SENT"], receivedAt: START - MINUTE });
    await expect(box.start()).resolves.toMatchObject({ latest: [], matchesLastWeek: 0, onlyOwnLetters: true });
    box.arrive("answer long ago", { receivedAt: START - 90 * 24 * 60 * MINUTE });
    await expect(box.start()).resolves.toMatchObject({ latest: [expect.stringContaining("id answer long ago")], onlyOwnLetters: false });
  });

  it("refuses a search that half the mailbox matches", async () => {
    const box = mailbox();
    for (let index = 0; index <= 300; index += 1) box.arrive(`l${index}`, { receivedAt: START - index });
    await expect(box.start()).rejects.toMatchObject({ code: "AGENT_GMAIL_CHECK_QUERY_TOO_BROAD" });
  });

  it("finds a new letter, again while the find is not kept, and once it is, no more", async () => {
    const box = mailbox();
    const position = await started(box);
    box.pass(5 * MINUTE);
    box.arrive("reply");
    const first = await box.look(position);
    expect(first).toMatchObject({ kind: "found", letters: [expect.stringContaining("id reply")], total: 1 });
    await expect(box.look(position)).resolves.toMatchObject({ kind: "found", total: 1 });
    await expect(box.look((first as { position: JsonObject }).position)).resolves.toMatchObject({ kind: "quiet" });
  });

  it("takes neither a sent letter nor a draft for news, and a letter to oneself does count", async () => {
    const box = mailbox();
    const position = await started(box);
    box.arrive("sent", { labels: ["SENT"] });
    box.arrive("draft", { labels: ["DRAFT"] });
    const own = await box.look(position);
    expect(own).toMatchObject({ kind: "quiet" });
    box.arrive("self", { labels: ["SENT", "INBOX"] });
    await expect(box.look((own as { position: JsonObject }).position)).resolves.toMatchObject({ kind: "found", letters: [expect.stringContaining("id self")], total: 1 });
  });

  it("names a part of a pile and counts all of it", async () => {
    const box = mailbox();
    const position = await started(box);
    for (let index = 0; index < 90; index += 1) box.arrive(`l${index}`, { receivedAt: START + index });
    box.pass(MINUTE);
    const result = await box.look(position);
    expect(result).toMatchObject({ kind: "found", total: 90 });
    expect(result.kind === "found" && result.letters.length).toBeLessThanOrEqual(25);
    await expect(box.look((result as { position: JsonObject }).position)).resolves.toMatchObject({ kind: "quiet" });
  });

  it("starts from the present of another account connected instead", async () => {
    let account = "account-1";
    const box = mailbox({ account: async () => ({ accessToken: "token", externalAccountId: account }) });
    const position = await started(box);
    account = "account-2";
    box.arrive("theirs");
    const moved = await box.look(position);
    expect(moved).toMatchObject({ kind: "quiet", position: { account: "account-2" } });
    box.arrive("next");
    await expect(box.look((moved as { position: JsonObject }).position)).resolves.toMatchObject({ kind: "found", total: 1 });
  });

  it.each([
    ["no account", async () => null, null, { code: "AGENT_GOOGLE_WORKSPACE_NOT_CONNECTED", kind: "access_lost" }],
    ["a withdrawn grant", async () => { throw new AppError("AGENT_GOOGLE_AUTH_EXPIRED", "истёк"); }, null, { code: "AGENT_GOOGLE_AUTH_EXPIRED", kind: "access_lost" }],
    ["an error page of the token service", async () => { throw new AppError("AGENT_GOOGLE_OAUTH_RESPONSE_INVALID", "непонятно"); }, null, { code: "AGENT_GOOGLE_OAUTH_RESPONSE_INVALID", kind: "unavailable" }],
    ["a mailbox closed to the token", undefined, new GmailCallError("auth", 401, "authError"), { code: "AGENT_GMAIL_ACCESS_LOST", kind: "access_lost" }],
    ["an account without a mailbox", undefined, new GmailCallError("no_mailbox", 400, "failedPrecondition"),
      { code: "AGENT_GMAIL_NO_MAILBOX", detail: "У подключённого аккаунта Google нет почтового ящика Gmail", kind: "access_lost" }],
    ["a mail service that does not answer", undefined, new GmailCallError("transient", 503, null), { code: "AGENT_GMAIL_UNAVAILABLE", kind: "unavailable" }],
  ])("tells %s from an empty mailbox", async (_name, account, error, expected) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const box = mailbox(account === undefined ? {} : { account });
    box.fail(error);
    await expect(box.start()).resolves.toEqual(expected);
    await expect(box.look({ account: "account-1", lookedAt: START / 1_000, seen: {} })).resolves.toEqual(expected);
  });

  it("does not take a mistake of its own for a silent Google", async () => {
    const box = mailbox();
    box.fail(new TypeError("undefined is not a function"));
    await expect(box.look({ account: "account-1", lookedAt: START / 1_000, seen: {} })).rejects.toThrow(TypeError);
  });

  it("tells every incoming letter exactly once", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const event = fc.record({
      // Google shows some letters in a search only later than it received them, up to a few days.
      delay: fc.oneof(fc.constant(0), fc.integer({ max: 5 * 24 * 60, min: 0 })),
      failed: fc.boolean(),
      kept: fc.boolean(),
      letters: fc.integer({ max: 3, min: 0 }),
      own: fc.boolean(),
      wait: fc.integer({ max: 24 * 60, min: 1 }),
    });
    await fc.assert(fc.asyncProperty(fc.array(event, { maxLength: 12 }), async (events) => {
      const box = mailbox();
      let position = await started(box);
      const told: string[] = [];
      const expected: string[] = [];
      let count = 0;
      const look = async (kept: boolean) => {
        const result = await box.look(position);
        if (result.kind === "found" && kept) told.push(...result.letters.map((line) => /^id (\S+),/u.exec(line)![1]!));
        if ((result.kind === "found" && kept) || result.kind === "quiet") position = result.position;
      };
      for (const { delay, failed, kept, letters, own, wait } of events) {
        for (let index = 0; index < letters; index += 1) {
          count += 1;
          const visibleFrom = START + delay * MINUTE;
          box.arrive(`l${count}`, { ...(own ? { labels: ["SENT"] } : {}), visibleFrom });
          if (!own) expected.push(`l${count}`);
        }
        box.pass(wait * MINUTE);
        if (failed) box.fail(new GmailCallError("transient", 503, null));
        await look(kept);
        box.fail(null);
      }
      box.pass(5 * 24 * 60 * MINUTE);
      await look(true);
      expect(told.sort()).toEqual(expected.sort());
    }), { numRuns: 200 });
  });
});
