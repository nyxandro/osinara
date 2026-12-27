/**
 * Owner waiting tests.
 *
 * Constructs covered:
 * - `waitForOwner`: the three endings, and which troubles are told, once each, while waiting goes on.
 */
import { describe, expect, it } from "vitest";

import type { TelegramWebhookState } from "../telegram-webhook.js";
import { waitForOwner, type OwnerWaitInput, type OwnerWaitStatus } from "./owner-wait.js";

const START = new Date("2026-12-24T19:00:00.500Z");
const QUIET: TelegramWebhookState = {
  hasCustomCertificate: false,
  lastErrorAt: null,
  lastErrorMessage: null,
  pendingUpdateCount: 0,
  url: "https://bot.example.com/v1/telegram",
};
const failing = (message: string, at: string): TelegramWebhookState => ({
  ...QUIET, lastErrorAt: new Date(at), lastErrorMessage: message, pendingUpdateCount: 1,
});

/** Time moves only through `sleep`; `polls` are the answers in turn, the last one repeats. */
function scene(input: { ownerAfter?: number; polls?: readonly (Error | TelegramWebhookState)[] } = {}) {
  let now = START.getTime();
  let asked = 0;
  let read = 0;
  const polls = input.polls ?? [QUIET];
  const statuses: OwnerWaitStatus[] = [];
  const stop = new AbortController();
  const wait: OwnerWaitInput = {
    clock: () => new Date(now),
    expiresAt: new Date(START.getTime() + 15 * 60_000),
    hasOwner: async () => ++asked > (input.ownerAfter ?? Number.POSITIVE_INFINITY),
    onStatus: (status) => statuses.push(status),
    readWebhook: async () => {
      const answer = polls[Math.min(read++, polls.length - 1)]!;
      if (answer instanceof Error) throw answer;
      return answer;
    },
    signal: stop.signal,
    sleep: async (milliseconds) => { now += milliseconds; },
  };
  return { asked: () => asked, statuses, stop, wait };
}

describe("waitForOwner", () => {
  it("ends as soon as the owner has connected", async () => {
    const { asked, statuses, wait } = scene({ ownerAfter: 4 });
    await expect(waitForOwner(wait)).resolves.toBe("connected");
    expect(asked()).toBe(5);
    expect(statuses).toEqual([]);
  });

  it("ends with the link, after one last look for the owner", async () => {
    await expect(waitForOwner(scene().wait)).resolves.toBe("expired");
    const late = scene({ ownerAfter: 0 });
    await expect(waitForOwner({ ...late.wait, expiresAt: START })).resolves.toBe("connected");
  });

  it("ends at once when the person stops waiting, without sitting out the pause", async () => {
    const { stop, wait } = scene();
    const waiting = waitForOwner({ ...wait, sleep: () => new Promise(() => undefined) });
    await new Promise((resolve) => setImmediate(resolve));
    stop.abort();
    await expect(waiting).resolves.toBe("stopped");
  });

  it("tells about a closed port once and still notices the owner afterwards", async () => {
    const { statuses, wait } = scene({
      ownerAfter: 10,
      polls: [
        QUIET,
        failing("Connection timed out", "2026-12-24T19:00:20Z"),
        failing("Connection timed out", "2026-12-24T19:00:40Z"),
      ],
    });
    await expect(waitForOwner(wait)).resolves.toBe("connected");
    expect(statuses).toMatchObject([{ code: "OSINARA_TELEGRAM_DELIVERY_PORT_CLOSED", kind: "delivery-problem" }]);
  });

  it("does not repeat an error of an earlier attempt, but keeps one from the same second", async () => {
    const old = scene({ ownerAfter: 3, polls: [failing("Connection refused", "2026-12-24T18:59:59Z")] });
    await waitForOwner(old.wait);
    expect(old.statuses).toEqual([]);

    const fresh = scene({ ownerAfter: 3, polls: [failing("Connection refused", "2026-12-24T19:00:00Z")] });
    await waitForOwner(fresh.wait);
    expect(fresh.statuses).toHaveLength(1);
  });

  it.each(["", "https://other.example.com/hook"])("notices that another program took the bot: %j", async (url) => {
    const { statuses, wait } = scene({ ownerAfter: 5, polls: [QUIET, { ...QUIET, url }] });
    await waitForOwner(wait);
    expect(statuses).toMatchObject([{ code: "OSINARA_TELEGRAM_WEBHOOK_TAKEN" }]);
  });

  it("survives a check that did not work and reports it", async () => {
    const { statuses, wait } = scene({ ownerAfter: 5, polls: [new Error("network"), new Error("network"), QUIET] });
    let calls = 0;
    const result = waitForOwner({
      ...wait,
      hasOwner: async () => {
        calls += 1;
        if (calls === 1) throw new Error("docker is busy");
        return await wait.hasOwner();
      },
    });
    await expect(result).resolves.toBe("connected");
    expect(statuses.map(({ kind }) => kind)).toEqual(["check-failed", "check-failed"]);
  });
});
