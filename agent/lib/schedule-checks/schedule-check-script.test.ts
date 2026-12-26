/**
 * A schedule's check as a script (#638).
 *
 * Constructs covered:
 * - Empty output is quiet, printed text is the event, a non-zero exit is a broken script, and one stopped by its time
 *   limit is told apart from other failures.
 * - The same output is reported once; after a look that printed nothing it counts as new again.
 * - Output reaches the model bounded; a failure keeps the end of stderr, where errors are.
 * - The script runs through an environment variable under its own timeout, so no quoting of the model's text is needed,
 *   in the sandbox of its chat with the folders a Bash call there would get.
 * - NUL bytes, which PostgreSQL text cannot store, never reach the result.
 */
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import { SCHEDULE_CHECK_OUTPUT_MAX_LENGTH, SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS } from "./schedule-check-contract.js";
import {
  createScriptCheckRunner, readScriptCheck, SCRIPT_CHECK_DETAIL_MAX_LENGTH, scriptCheckProcess, type ScriptCheckTarget,
} from "./schedule-check-script.js";

const DIGEST = { digest: expect.stringMatching(/^[0-9a-f]{64}$/u) };
const read = (result: { exitCode: number; stderr: string; stdout: string }) => readScriptCheck(result, null);

describe("a schedule's script", () => {
  it("treats empty or blank output of a successful check as nothing yet", () => {
    expect(read({ exitCode: 0, stderr: "curl progress", stdout: "" })).toEqual({ kind: "quiet", position: null });
    expect(read({ exitCode: 0, stderr: "", stdout: " \n\t\n" })).toEqual({ kind: "quiet", position: null });
  });

  it("wakes the agent with what the check printed", () => {
    expect(read({ exitCode: 0, stderr: "", stdout: "\nЗапись на 12 ноября открыта\n" }))
      .toEqual({ kind: "found", output: "Запись на 12 ноября открыта", position: DIGEST });
  });

  it("reports the same output once, and again after a look that printed nothing", () => {
    const open = { exitCode: 0, stderr: "", stdout: "открыта" };
    const first = readScriptCheck(open, null);
    if (first.kind !== "found") throw new Error("the first look must find it");

    expect(readScriptCheck(open, first.position)).toEqual({ kind: "quiet", position: first.position });
    expect(readScriptCheck({ ...open, stdout: "открыта на 13-е" }, first.position).kind).toBe("found");
    const closed = readScriptCheck({ ...open, stdout: "" }, first.position);
    expect(closed).toEqual({ kind: "quiet", position: null });
    expect(readScriptCheck(open, null).kind).toBe("found");
  });

  it("reports a broken check with its exit code and the end of stderr", () => {
    const stderr = `${"x".repeat(5_000)}\nTraceback: KeyError 'price'`;
    const outcome = read({ exitCode: 1, stderr, stdout: "частичный вывод" });

    expect(outcome).toMatchObject({ detail: expect.stringMatching(/^exit code 1: /u), errorCode: "AGENT_SCHEDULE_CHECK_FAILED", kind: "broken" });
    expect(outcome.kind === "broken" && outcome.detail.endsWith("Traceback: KeyError 'price'")).toBe(true);
    expect(outcome.kind === "broken" && outcome.detail.length).toBeLessThanOrEqual(SCRIPT_CHECK_DETAIL_MAX_LENGTH + "exit code 1: ".length);
  });

  it("falls back to stdout when a failed check wrote nothing to stderr", () => {
    expect(read({ exitCode: 2, stderr: "", stdout: "usage: grep" }))
      .toMatchObject({ detail: "exit code 2: usage: grep", kind: "broken" });
  });

  it("tells a timed-out check apart and names the check's own limit", () => {
    expect(read({ exitCode: 124, stderr: "AGENT_SANDBOX_RUNNER_PROCESS_TIMED_OUT: Command exceeded 120000 ms", stdout: "" }))
      .toEqual({
        detail: `exit code 124: the script ran longer than ${SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS} s and was stopped`,
        errorCode: "AGENT_SCHEDULE_CHECK_TIMED_OUT",
        kind: "broken",
      });
  });

  it("explains a check cut off for printing too much", () => {
    expect(read({ exitCode: 141, stderr: "", stdout: "x".repeat(65_536) }))
      .toMatchObject({ detail: expect.stringContaining("65536 bytes"), errorCode: "AGENT_SCHEDULE_CHECK_FAILED", kind: "broken" });
  });

  it("drops NUL bytes PostgreSQL cannot store", () => {
    expect(read({ exitCode: 0, stderr: "", stdout: "ок\u0000\u0000" })).toEqual({ kind: "found", output: "ок", position: DIGEST });
    expect(read({ exitCode: 0, stderr: "", stdout: "\u0000" })).toEqual({ kind: "quiet", position: null });
  });

  it("classifies every result into exactly one bounded outcome", () => {
    // The script is model-written and its output arbitrary: any result must map to one outcome,
    // the event only on a clean exit with visible text, and never past the model-facing bound.
    // Arbitrary text around a padding length keeps outputs past the bound cheap to shrink.
    const output = fc.tuple(fc.string({ maxLength: 40, unit: "grapheme" }), fc.nat({ max: 4_100 }), fc.boolean())
      .map(([text, padding, before]) => before ? `${"ж".repeat(padding)}${text}` : `${text}${"ж".repeat(padding)}`);
    fc.assert(fc.property(
      fc.integer({ max: 255, min: 0 }),
      output,
      output,
      (exitCode, stdout, stderr) => {
        const outcome = read({ exitCode, stderr, stdout });
        const visible = stdout.replaceAll("\u0000", "").trim();
        expect(outcome.kind === "found").toBe(exitCode === 0 && visible !== "");
        expect(outcome.kind === "quiet").toBe(exitCode === 0 && visible === "");
        if (outcome.kind === "found") {
          expect(outcome.output.length).toBeLessThanOrEqual(SCHEDULE_CHECK_OUTPUT_MAX_LENGTH);
          if (visible.length <= SCHEDULE_CHECK_OUTPUT_MAX_LENGTH) expect(outcome.output).toBe(visible);
        }
        if (outcome.kind === "broken") {
          expect(outcome.detail.startsWith(`exit code ${exitCode}: `)).toBe(true);
          expect(outcome.detail.length).toBeLessThanOrEqual(SCRIPT_CHECK_DETAIL_MAX_LENGTH + "exit code 255: ".length);
          expect(outcome.detail).not.toContain("\u0000");
        }
      },
    ), { examples: [[0, "", ""], [0, "x".repeat(4_001), ""], [124, "", ""], [1, "", ""], [0, "\u0000", ""], [2, "", "\u0000ошибка"]] });
  });

  it("passes the script through an environment variable under its own timeout", () => {
    const script = `curl -s 'https://example.com/?a=1&b="2"' | grep -q "Запись открыта" && echo открыта`;
    const process = scriptCheckProcess(script);

    expect(process.command).toBe(
      `set -o pipefail; timeout --signal=TERM --kill-after=5s ${SCHEDULE_CHECK_SCRIPT_TIMEOUT_SECONDS} ` +
        "bash -c \"$OSINARA_CHECK_COMMAND\" 2> >(head -c 65536 >&2) | head -c 65536",
    );
    expect(process.env).toEqual({ OSINARA_CHECK_COMMAND: script });
  });
});

const CHECK = "curl -s https://clinic.example/slots | grep ноябрь";

function target(overrides: Partial<ScriptCheckTarget> = {}): ScriptCheckTarget {
  return {
    authorUserId: "user-1",
    familyId: "family-1",
    groupId: null,
    role: "member",
    sandbox: { agentSessionId: "ses-1", applicationSessionId: "app-1", pendingOperation: false, rotationRequested: false, sandboxSessionId: "thread-1" },
    scope: "personal",
    script: CHECK,
    timezone: "Asia/Tomsk",
    telegramChatId: "101",
    telegramChatType: "private",
    ...overrides,
  };
}

function runner(stdout: string) {
  const run = vi.fn().mockResolvedValue({ exitCode: 0, stderr: "", stdout });
  const openSandbox = vi.fn().mockResolvedValue({ run });
  return { openSandbox, run, runCheck: createScriptCheckRunner({ openSandbox }) };
}

describe("a script in its chat's sandbox", () => {
  it("checks in a private chat's sandbox as its author with personal and family folders", async () => {
    const { openSandbox, run, runCheck } = runner("открыта");

    await expect(runCheck(target(), null)).resolves.toEqual({ kind: "found", output: "открыта", position: DIGEST });

    const session = openSandbox.mock.calls[0]![0];
    expect(session.id).toBe("ses-1");
    expect(session.auth.current).toEqual({
      attributes: {
        applicationSessionId: "app-1",
        familyId: "family-1",
        memoryScopes: ["personal", "family"],
        role: "member",
        sandboxSessionId: "thread-1",
        scheduleTimezone: "Asia/Tomsk",
        telegramChatId: "101",
        telegramChatType: "private",
      },
      authenticator: "telegram",
      principalId: "user-1",
      principalType: "user",
    });
    expect(run).toHaveBeenCalledWith(expect.objectContaining({ env: { OSINARA_CHECK_COMMAND: CHECK } }));
    expect(run.mock.calls[0]![0].command).not.toContain(CHECK);
  });

  it("checks in a family group's sandbox with the family folder only", async () => {
    const { openSandbox, runCheck } = runner("");

    await expect(runCheck(target({
      groupId: "group-1", scope: "family", telegramChatId: "-100200", telegramChatType: "supergroup",
    }), null)).resolves.toEqual({ kind: "quiet", position: null });

    expect(openSandbox.mock.calls[0]![0].auth.current.attributes).toMatchObject({
      groupId: "group-1",
      groupType: "family_private",
      memoryScopes: ["family"],
    });
  });
});
