/**
 * From files on the disk to a working assistant.
 *
 * Constructs covered:
 * - The order that makes a kill at any moment safe: `data-started` before the first command that can create
 *   the database, `webhookAttemptedAt` before `setWebhook`, `done` only after it.
 * - Downloads before the database; the update timer after everything runs.
 * - A failed step is repeated or left for later, and the next run finishes the rest.
 * - A kill at every single command: the next run ends the same way.
 */
import { describe, expect, it } from "vitest";

import { commandFailure } from "../docker-setup/setup-host.test-support.js";
import type { InstallerError } from "../errors.js";
import { ENV_PATH } from "../host-layout.js";
import { POSTGRES_VOLUME } from "../state/docker-resources.js";
import { readInstallationState, type InstallationState } from "../state/installation-state.js";
import { CANCELLED_CODE } from "../errors.js";
import { createDockerStack } from "./docker-stack.js";
import { createInstallTest, putInstallation, type InstallTest } from "./fake-docker.test-support.js";
import type { Answer } from "./install-context.test-support.js";
import { readEnvironmentValue, runInstallation } from "./steps.js";

const WEBHOOK = "https://bot.example.com/v1/telegram";

async function prepare(
  answers: readonly Answer[] = [], change: Partial<InstallationState> = {},
  overrides: Parameters<typeof createInstallTest>[0] = {},
): Promise<InstallTest> {
  const test = createInstallTest({ ...overrides, answers });
  await putInstallation(test, change);
  return test;
}

async function saved({ server }: InstallTest): Promise<InstallationState> {
  return (await readInstallationState(server.host))!;
}

async function run(test: InstallTest): Promise<InstallationState> {
  return await runInstallation(test.context, createDockerStack(test.context), await saved(test));
}

/** The state file as it is on the disk when each line of the journal begins. */
function watchState(test: InstallTest): Map<string, InstallationState> {
  const seen = new Map<string, InstallationState>();
  test.docker.before = async (line) => {
    if (!seen.has(line)) seen.set(line, await saved(test));
  };
  return seen;
}

const seenAt = (seen: Map<string, InstallationState>, start: string): InstallationState =>
  [...seen].find(([line]) => line.startsWith(start))![1];
/** The first command that makes the volume of the database. */
const FIRST_DATA_COMMAND = "application up --detach --remove-orphans";

describe("the remaining steps", () => {
  it("record every point of no return before crossing it", async () => {
    const test = await prepare();
    const seen = watchState(test);

    const result = await run(test);

    expect(seenAt(seen, "application up --detach --no-build --no-deps memory-embedding").phase).toBe("staged");
    expect(seenAt(seen, FIRST_DATA_COMMAND)).toMatchObject({ phase: "data-started", webhookAttemptedAt: null });
    expect(seenAt(seen, "telegram setWebhook")).toMatchObject({
      phase: "data-started", webhookAttemptedAt: expect.any(String),
    });
    expect(result).toMatchObject({ lastError: null, phase: "done" });
    await expect(saved(test)).resolves.toEqual(result);
  });

  it("create no database before its password is final", async () => {
    const test = await prepare();
    const phases: string[] = [];
    test.docker.before = async () => {
      if (test.server.volumes.some(({ name }) => name === POSTGRES_VOLUME)) phases.push((await saved(test)).phase);
    };

    await run(test);

    expect(phases.length).toBeGreaterThan(0);
    expect(phases).not.toContain("staged");
  });

  it("start with the address and end with Telegram, the update timer after the services", async () => {
    const test = await prepare();
    const { docker } = test;

    await run(test);

    const order = [
      "application up --detach --no-build --no-deps edge", "proxy up", "docker run", FIRST_DATA_COMMAND,
      "systemctl enable --now osinara-deploy.timer", "telegram setWebhook",
    ].map((start) => docker.at(start));
    expect(order).toEqual([...order].sort((left, right) => left - right));
    // `edge` has been unhealthy alone, and `up --wait` would refuse to go on with it.
    expect(docker.at("application stop edge")).toBeLessThan(docker.at(FIRST_DATA_COMMAND));
  });

  it("are the same for an installation that already has data, without going back", async () => {
    const attemptedAt = "2026-12-24T19:20:00.000Z";
    const test = await prepare([], { phase: "data-started", webhookAttemptedAt: attemptedAt });
    test.docker.startEverything();
    const environment = await readEnvironmentValue(test.context, "POSTGRES_PASSWORD");

    await expect(run(test)).resolves.toMatchObject({ phase: "done", webhookAttemptedAt: attemptedAt });

    await expect(readEnvironmentValue(test.context, "POSTGRES_PASSWORD")).resolves.toBe(environment);
    expect(test.telegramBot.webhookUrl).toBe(WEBHOOK);
  });

  it("do not connect Telegram while Osinara does not answer", async () => {
    let healthy = false;
    const test = await prepare([() => {
      healthy = true;
      return "retry";
    }], {}, {
      // `edge` alone answers "502": enough for the address, not for messages.
      requestHealth: async () => ({ status: healthy ? 200 : 502, tls: "trusted" }),
    });
    const seen = watchState(test);

    await run(test);

    expect(test.failures).toEqual(["OSINARA_INSTALL_HTTPS_UNHEALTHY"]);
    expect(seenAt(seen, "telegram setWebhook").lastError).toMatchObject({ step: "final-https" });
    expect((await saved(test)).lastError).toBeNull();
  });
});

describe("a failed step", () => {
  it.each([
    ["updater", "docker run", "staged"],
    ["memory-model", "application up --detach --no-build --no-deps memory-embedding", "staged"],
    ["services", FIRST_DATA_COMMAND, "data-started"],
    ["services", "systemctl enable", "data-started"],
  ] as const)("%s is recorded, and the next run does what is left", async (step, command, phase) => {
    const test = await prepare(["stop"]);
    test.docker.before = (line) => {
      if (line.startsWith(command)) throw commandFailure("docker", "something went wrong", 1);
    };

    await expect(run(test)).rejects.toMatchObject({ code: CANCELLED_CODE });
    await expect(saved(test)).resolves.toMatchObject({ lastError: { step }, phase, webhookAttemptedAt: null });
    expect(test.telegramBot.webhookUrl).toBe("");

    test.docker.before = () => undefined;
    await expect(run(test)).resolves.toMatchObject({ lastError: null, phase: "done" });
  });

  it("webhook leaves the installation unfinished", async () => {
    const test = await prepare(["retry", "stop"]);
    test.telegramBot.refusal = { description: "Bad Request: bad webhook: Failed to resolve host", status: 400 };

    await expect(run(test)).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(test.telegramBot.calls).toEqual(["setWebhook", "setWebhook"]);
    await expect(saved(test)).resolves.toMatchObject({
      lastError: { code: "OSINARA_INSTALL_TELEGRAM_WEBHOOK_SET_FAILED", step: "webhook" },
      phase: "data-started",
      webhookAttemptedAt: expect.any(String),
    });
  });

  it("webhook with a replaced token says what will help, because trying again cannot", async () => {
    const test = await prepare(["stop"]);
    const shown: unknown[] = [];
    const context = { ...test.context, output: { ...test.context.output, failure: (error: unknown) => void shown.push(error) } };
    test.telegramBot.refusal = { description: "Unauthorized", status: 401 };

    await expect(runInstallation(context, createDockerStack(context), await saved(test)))
      .rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(shown).toEqual([expect.objectContaining({ code: "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED" })]);
    expect((shown[0] as InstallerError).hint).toContain("Начать заново");
  });

  it("caused by the stop of the program ends with the reason of the stop", async () => {
    const test = await prepare();
    test.docker.before = (line) => {
      if (!line.startsWith(FIRST_DATA_COMMAND)) return;
      test.stop();
      throw new Error("the command was killed");
    };

    const error = await run(test).catch((caught: unknown) => caught);

    expect(error).toBe(test.context.signal.reason);
    expect(test.asked).toEqual([]);
    await expect(saved(test)).resolves.toMatchObject({ lastError: null, phase: "data-started" });
  });
});

it("a kill at any command is repaired by the next run", async () => {
  const rehearsal = await prepare();
  await run(rehearsal);
  const total = rehearsal.docker.journal.length;
  expect(total).toBeGreaterThan(15);

  for (let killedAt = 1; killedAt <= total; killedAt += 1) {
    const test = await prepare();
    const environment = await test.context.host.fs.readFile(test.server.path(ENV_PATH), "utf8");
    let killed = "";
    test.docker.before = (line) => {
      if (test.docker.journal.length < killedAt) return;
      if (killed === "") killed = line;
      // Everything after the kill fails too: the process no longer exists.
      if (!test.context.signal.aborted) test.stop();
      throw new Error("killed");
    };
    await expect(run(test), `kill at ${killedAt}`).rejects.toBeDefined();
    const between = await saved(test);
    if (test.server.volumes.some(({ name }) => name === POSTGRES_VOLUME)) expect(between.phase, killed).toBe("data-started");
    if (test.telegramBot.webhookUrl !== "") expect(between.webhookAttemptedAt, killed).not.toBeNull();
    expect(between.phase, killed).not.toBe("done");

    // The next run of the program: the same server, a new context.
    test.docker.before = () => undefined;
    const next = { ...test.context, signal: new AbortController().signal, sleep: async () => undefined };
    await expect(runInstallation(next, createDockerStack(next), between), killed).resolves.toMatchObject({ phase: "done" });
    expect(await test.context.host.fs.readFile(test.server.path(ENV_PATH), "utf8"), killed).toBe(environment);
    expect(test.telegramBot.webhookUrl, killed).toBe(WEBHOOK);
  }
});
