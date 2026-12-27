/**
 * The last screen: the owner's link.
 *
 * Constructs covered:
 * - Connected, expired, stopped: a finished installation stays finished whichever happens.
 * - An assistant that already has an owner never gets a second link.
 * - The code is a secret; delivery trouble is told once while the wait goes on.
 * - A link that could not be made is a repeatable step.
 */
import { describe, expect, it } from "vitest";

import { commandFailure } from "../docker-setup/setup-host.test-support.js";
import { sleepFor } from "../images/timing.js";
import { readInstallationState } from "../state/installation-state.js";
import { CANCELLED_CODE } from "../errors.js";
import { createDockerStack } from "./docker-stack.js";
import { createInstallTest, OWNER_CODE, putInstallation, type InstallTest } from "./fake-docker.test-support.js";
import { BOT_USERNAME, type Answer } from "./install-context.test-support.js";
import { connectOwner } from "./owner-link.js";

const LINK = `https://t.me/${BOT_USERNAME}?start=${OWNER_CODE}`;

async function installed(
  answers: readonly Answer[] = [], overrides: Parameters<typeof createInstallTest>[0] = {},
): Promise<InstallTest> {
  const test = createInstallTest({ ...overrides, answers });
  await putInstallation(test, { phase: "done" });
  test.docker.startEverything();
  test.telegramBot.webhookUrl = "https://bot.example.com/v1/telegram";
  return test;
}

const connect = (test: InstallTest): Promise<void> => connectOwner(test.context, createDockerStack(test.context));
const texts = (test: InstallTest): string[] => test.shown.map(({ text }) => text);
const linksMade = (test: InstallTest): number =>
  test.docker.journal.filter((line) => line.includes("create-bootstrap-code")).length;

describe("the owner's link", () => {
  it("is shown, kept out of the log, and the wait ends when somebody uses it", async () => {
    const test = await installed();
    test.docker.ownerOpensLink = true;

    await connect(test);

    expect(texts(test)).toContain(LINK);
    expect(test.redacted).toContain(OWNER_CODE);
    expect(test.shown.some(({ kind }) => kind === "success")).toBe(true);
    expect(test.shown.some(({ kind }) => kind === "warning")).toBe(false);
  });

  it("is not made for an assistant that has an owner", async () => {
    const test = await installed();
    test.server.database = "owned";

    await connect(test);

    expect(linksMade(test)).toBe(0);
    expect(test.docker.changes).toEqual([]);
  });

  it("that nobody opened is an ordinary end with the command for a new one", async () => {
    const test = await installed();

    await connect(test);

    expect(test.shown.at(-2)?.kind).toBe("warning");
    expect(texts(test).at(-1)).toContain("sudo osinara owner-bootstrap");
    await expect(readInstallationState(test.server.host)).resolves.toMatchObject({ lastError: null, phase: "done" });
  });

  // Ctrl+C can come while the database is asked, while Telegram is asked and between two checks.
  it.each(["docker exec", "telegram getWebhookInfo"])(
    "can be left while %s runs: Osinara is installed, so it is not a cancelled installation", async (moment) => {
      // The real timer: a stopped one rejects a moment later than the made-up one of the other tests.
      const test: InstallTest = await installed([], { sleep: () => sleepFor(0, test.context.signal) });
      test.docker.before = (line) => {
        if (!line.startsWith(moment) || linksMade(test) === 0) return;
        test.stop();
        throw new Error("the request was cut off");
      };

      await expect(connect(test)).resolves.toBeUndefined();

      expect(test.shown.at(-2)?.kind).toBe("warning");
      expect(texts(test).at(-1)).toContain("sudo osinara owner-bootstrap");
    },
  );

  it("can be left between two checks", async () => {
    let paused = 0;
    const test: InstallTest = createInstallTest({ sleep: async () => {
      paused += 1;
      test.stop();
      // The real timer wakes up with an error only after the stop was announced.
      await new Promise((resolve) => setImmediate(resolve));
      throw test.context.signal.reason;
    } });
    await putInstallation(test, { phase: "done" });
    test.docker.startEverything();

    await expect(connect(test)).resolves.toBeUndefined();

    expect(paused).toBe(1);
    expect(test.shown.at(-2)?.kind).toBe("warning");
  });

  it("tells once why messages do not arrive and still notices the owner", async () => {
    const test = await installed();
    test.telegramBot.lastError = { at: new Date(test.context.now().getTime() + 1_000), message: "Connection timed out" };
    let polls = 0;
    test.docker.before = (line) => {
      if (line !== "telegram getWebhookInfo") return;
      polls += 1;
      if (polls === 3) test.docker.ownerOpensLink = true;
    };

    await connect(test);

    expect(polls).toBe(3);
    expect(test.failures).toHaveLength(1);
    expect(test.shown.some(({ kind }) => kind === "success")).toBe(true);
  });

  it("survives checks that fail for a while and reports them only to the log", async () => {
    const test = await installed();
    let failed = false;
    test.docker.before = (line) => {
      if (line !== "telegram getWebhookInfo" || failed) return;
      failed = true;
      test.docker.ownerOpensLink = true;
      throw new Error("no network");
    };

    await connect(test);

    expect(test.failures).toEqual([]);
    expect(test.events.map(({ event }) => event)).toContain("OWNER_WAIT_CHECK_FAILED");
    expect(test.shown.some(({ kind }) => kind === "success")).toBe(true);
  });

  it("is asked for again when the agent could not make one", async () => {
    const test = await installed(["retry", "stop"]);
    test.docker.before = (line) => {
      if (line.includes("create-bootstrap-code")) throw commandFailure("docker", "the agent is not ready", 1);
    };

    await expect(connect(test)).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(linksMade(test)).toBe(2);
    expect(texts(test)).not.toContain(LINK);
    await expect(readInstallationState(test.server.host)).resolves.toMatchObject({
      lastError: { step: "owner-link" }, phase: "done",
    });
  });
});
