/**
 * A failed step as a question.
 *
 * Constructs covered:
 * - `attemptStep`: repeats the same step, records the failure for the next run, ends on "stop".
 * - A stopped program is not a failure: its own reason passes, nothing is asked or recorded.
 * - `recordFailure`: without files on the disk there is nothing to record.
 */
import { existsSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { CANCELLED_CODE, InstallerError } from "../errors.js";
import { readInstallationState } from "../state/installation-state.js";
import { cancelled } from "./context.js";
import { createInstallTest, putInstallation, type InstallTest } from "./fake-docker.test-support.js";
import { createTestContext } from "./install-context.test-support.js";
import { attemptStep, rethrowIfStopped } from "./retry.js";

const refusal = (): InstallerError => new InstallerError("SOME_STEP_FAILED", "не вышло");

function failingTimes(count: number, error: () => Error = refusal): { calls: number; run: () => Promise<string> } {
  const step = {
    calls: 0,
    run: async () => {
      step.calls += 1;
      if (step.calls <= count) throw error();
      return "result";
    },
  };
  return step;
}

describe("a step of the installation", () => {
  it("is repeated until it works and returns its result", async () => {
    const test = createTestContext({ answers: ["retry", ""] });
    const step = failingTimes(2);

    await expect(attemptStep(test.context, "images", "Скачиваю", step.run)).resolves.toBe("result");

    expect(step.calls).toBe(3);
    expect(test.failures).toEqual(["SOME_STEP_FAILED", "SOME_STEP_FAILED"]);
    expect(test.steps.map(({ outcome }) => outcome)).toEqual(["failed", "failed", "done"]);
    expect(test.asked.map(({ defaultValue }) => defaultValue)).toEqual(["retry", "retry"]);
  });

  it("records where it stopped before it asks, and stopping can be continued", async () => {
    const recorded: unknown[] = [];
    const test: InstallTest = createInstallTest({ answers: [async () => {
      recorded.push((await readInstallationState(test.server.host))?.lastError);
      return "stop";
    }] });
    await putInstallation(test);

    await expect(attemptStep(test.context, "images", "Скачиваю", failingTimes(1).run))
      .rejects.toMatchObject({ code: CANCELLED_CODE, hint: cancelled().hint });

    expect(recorded).toEqual([{ at: "2026-12-24T19:00:00.500Z", code: "SOME_STEP_FAILED", step: "images" }]);
  });

  it("records an unexpected error under a code that can be reported", async () => {
    const test = createInstallTest({ answers: ["stop"] });
    await putInstallation(test);

    await expect(attemptStep(test.context, "images", "Скачиваю", failingTimes(1, () => new TypeError("a bug")).run))
      .rejects.toMatchObject({ code: CANCELLED_CODE });

    await expect(readInstallationState(test.server.host)).resolves.toMatchObject({
      lastError: { code: "OSINARA_CLI_OPERATION_FAILED", step: "images" },
    });
    expect(test.events).toContainEqual({ details: { error: expect.any(TypeError), step: "images" }, event: "INSTALL_STEP_FAILED" });
  });

  it("before the files exist fails into the log only", async () => {
    const test = createTestContext({ answers: ["retry"] });

    await attemptStep(test.context, "bot-token", "Проверяю", failingTimes(1).run);

    expect(existsSync(test.server.host.paths.baseDir)).toBe(false);
    expect(test.events.map(({ event }) => event)).toEqual(["INSTALL_STEP_FAILED"]);
  });

  it("ends with the reason of the stop whatever it broke", async () => {
    const test = createInstallTest();
    await putInstallation(test);

    const work = attemptStep(test.context, "images", "Скачиваю", async () => {
      test.stop();
      throw refusal();
    });

    await expect(work).rejects.toMatchObject({ code: CANCELLED_CODE });
    await expect(work).rejects.toBe(test.context.signal.reason);
    expect(test.asked).toEqual([]);
    await expect(readInstallationState(test.server.host)).resolves.toMatchObject({ lastError: null });
  });

  it("does not turn a refusal inside a step into another question", async () => {
    const test = createTestContext();
    const stopped = cancelled();

    await expect(attemptStep(test.context, "images", "Скачиваю", async () => { throw stopped; })).rejects.toBe(stopped);

    expect(test.asked).toEqual([]);
    expect(test.failures).toEqual([]);
  });

  it("ends when the program is stopped while the question is open", async () => {
    const test: ReturnType<typeof createTestContext> = createTestContext({ answers: [() => {
      test.stop();
      return "retry";
    }] });
    const step = failingTimes(5);

    await expect(attemptStep(test.context, "images", "Скачиваю", step.run)).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(step.calls).toBe(1);
  });
});

it("an ordinary error of a running program is left to the caller", () => {
  const { signal } = new AbortController();
  expect(() => rethrowIfStopped({ signal }, refusal())).not.toThrow();
});
