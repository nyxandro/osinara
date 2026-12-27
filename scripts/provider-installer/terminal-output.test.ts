/**
 * Installer screen tests.
 *
 * Constructs covered:
 * - `createTerminalOutput` and `formatFailure`: what a person is told, what only the log receives.
 * - `createProgressReporter`: live line on a terminal, sparse lines elsewhere, outcome and duration.
 */
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstallLog, StepHandle } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { createProgressReporter, createTerminalOutput, formatFailure } from "./terminal-output.js";

const LOG_PATH = "/var/log/osinara-install.log";

function memoryLog() {
  const events: { details?: Readonly<Record<string, unknown>>; event: string }[] = [];
  const log: InstallLog = {
    path: LOG_PATH,
    redact: () => undefined,
    write: (event, details) => void events.push({ details, event }),
  };
  return { events, log };
}

function screen(terminal: { columns: number } | null) {
  const writes: string[] = [];
  const stream = Object.assign(new PassThrough(), terminal === null ? {} : { ...terminal, isTTY: true });
  const write = stream.write.bind(stream);
  stream.write = ((chunk: string) => {
    writes.push(chunk);
    return write(chunk);
  }) as typeof stream.write;
  stream.resume();
  return { stream, text: () => writes.join(""), writes };
}

/** What stays on the screen: each carriage return or erase starts the current line over. */
function permanentLines(text: string): string[] {
  return stripVTControlCharacters(text).split("\n").map((line) => line.slice(line.lastIndexOf("\r") + 1));
}

/** A step that finishes when the test says so. */
function controlledStep() {
  let handle!: StepHandle;
  let finish!: (outcome?: Error) => void;
  const run = (step: StepHandle): Promise<string> => new Promise((resolve, reject) => {
    handle = step;
    finish = (outcome) => outcome ? reject(outcome) : resolve("ready");
  });
  return { finish: (outcome?: Error) => finish(outcome), run, update: (detail: string) => handle.update(detail) };
}

describe("createTerminalOutput", () => {
  it("shows the real cause, then the code, the next action and the log file", () => {
    const { log, events } = memoryLog();
    const { stream, text } = screen(null);
    const cause = new InstallerError("OSINARA_PORT_BUSY", "Порт 443 занят программой nginx", {
      cause: new Error("listen EADDRINUSE"),
      hint: "Остановите nginx",
    });
    const error = new InstallerError("OSINARA_PREPARE_FAILED", "Сервер не готов", { cause });

    createTerminalOutput({ log, stream }).failure(error);

    const parts = ["Сервер не готов", "Порт 443 занят программой nginx", "(OSINARA_PORT_BUSY)", "Остановите nginx", LOG_PATH];
    const positions = parts.map((part) => text().indexOf(part));
    expect(positions).not.toContain(-1);
    expect(positions).toEqual([...positions].sort((left, right) => left - right));
    expect(text()).not.toMatch(/EADDRINUSE|OSINARA_PREPARE_FAILED/u);
    expect(events).toEqual([{ details: { error }, event: "SCREEN_FAILURE" }]);
  });

  it("sends an unexpected error to the log and only its stable code to the person", () => {
    const { log, events } = memoryLog();
    const { stream, text } = screen(null);
    const error = new TypeError("Cannot read properties of undefined");

    createTerminalOutput({ log, stream }).failure(error);

    expect(text()).toContain("OSINARA_CLI_OPERATION_FAILED");
    expect(text()).not.toContain("Cannot read");
    expect(events[0]?.details?.error).toBe(error);
  });

  it("writes every line to the log as well", () => {
    const { log, events } = memoryLog();
    const output = createTerminalOutput({ log, stream: screen(null).stream });
    output.heading("a");
    output.info("b");
    output.success("c");
    output.warning("d");
    expect(events.map(({ details }) => details?.text)).toEqual(["a", "b", "c", "d"]);
  });

  it("uses colours only on a terminal without NO_COLOR", () => {
    const coloured = (terminal: { columns: number } | null, env: NodeJS.ProcessEnv): boolean => {
      const { stream, text } = screen(terminal);
      createTerminalOutput({ env, log: memoryLog().log, stream }).success("ok");
      return /\u001b\[\d+m/u.test(text());
    };
    expect(coloured({ columns: 80 }, {})).toBe(true);
    expect(coloured({ columns: 80 }, { NO_COLOR: "1" })).toBe(false);
    expect(coloured(null, {})).toBe(false);
  });

  it("does not let outside text control the terminal", () => {
    const { stream, text } = screen(null);
    createTerminalOutput({ log: memoryLog().log, stream }).info("до\u001b[2J\u001b]0;взлом\u0007после\u0008\r");
    expect(text()).toBe("допосле\n");
  });

  it.each([
    ["closed by a string terminator", "до\u001b]0;взлом\u001b\\после", "допосле\n"],
    ["never closed", "до\u001b]0;взлом", "до\n"],
    ["with a link", "\u001b]8;;https://example.com\u0007текст\u001b]8;;\u0007", "текст\n"],
  ])("takes out a terminal command %s, whatever the version of Node", (_name, outside, shown) => {
    const { stream, text } = screen(null);
    createTerminalOutput({ log: memoryLog().log, stream }).info(outside);
    expect(text()).toBe(shown);
  });

  it("outlives a closed terminal and notes it once", async () => {
    const { log, events } = memoryLog();
    const { stream, writes } = screen({ columns: 80 });
    const output = createTerminalOutput({ log, stream });

    stream.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }));
    stream.emit("error", Object.assign(new Error("write EIO"), { code: "EIO" }));
    output.info("никто не видит");

    expect(writes).toEqual([]);
    expect(events.map(({ event }) => event)).toEqual(["TERMINAL_OUTPUT_LOST", "SCREEN_INFO"]);
  });
});

describe("formatFailure", () => {
  it("leaves out the action and the file when there are none", () => {
    expect(formatFailure(new InstallerError("OSINARA_TEST", "Не вышло")).split("\n")).toHaveLength(1);
  });
});

describe("createProgressReporter", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("returns the result and leaves one line with the outcome and duration", async () => {
    const { log, events } = memoryLog();
    const { stream, text } = screen({ columns: 80 });
    const step = controlledStep();
    const running = createProgressReporter({ env: { NO_COLOR: "1" }, log, stream }).step("Скачиваю", step.run);

    step.update("412 из 1000 МБ");
    await vi.advanceTimersByTimeAsync(65_000);
    expect(text()).toContain("412 из 1000 МБ");
    step.finish();

    await expect(running).resolves.toBe("ready");
    expect(permanentLines(text())).toEqual(["✓ Скачиваю (1 мин 5 с)", ""]);
    expect(events.map(({ event }) => event)).toEqual(["STEP_STARTED", "STEP_PROGRESS", "STEP_COMPLETED"]);
    expect(events.at(-1)?.details).toMatchObject({ durationMs: 65_000 });
  });

  it("passes the failure on and marks the step as failed", async () => {
    const { log, events } = memoryLog();
    const { stream, text } = screen({ columns: 80 });
    const failure = new Error("boom");

    await expect(createProgressReporter({ env: { NO_COLOR: "1" }, log, stream })
      .step("Запускаю", () => Promise.reject(failure))).rejects.toBe(failure);

    expect(permanentLines(text())[0]).toMatch(/^✗ Запускаю/u);
    expect(text()).not.toContain("boom");
    expect(events.at(-1)).toMatchObject({ details: { error: failure }, event: "STEP_FAILED" });
  });

  it("refreshes at most five times a second however often the detail changes", async () => {
    const { stream, writes } = screen({ columns: 80 });
    const step = controlledStep();
    const running = createProgressReporter({ log: memoryLog().log, stream }).step("Скачиваю", step.run);
    for (let index = 0; index < 1_000; index += 1) {
      step.update(`${index} МБ`);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(writes.length).toBeLessThanOrEqual(6);
    step.finish();
    await running;
  });

  it("shows elapsed time only when a step takes long", async () => {
    const { stream, text, writes } = screen({ columns: 80 });
    const step = controlledStep();
    const running = createProgressReporter({ log: memoryLog().log, stream }).step("Жду", step.run);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(text()).not.toMatch(/\d с/u);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(writes.at(-1)).toContain("7 с");
    step.finish();
    await running;
  });

  it("never draws a live line that would wrap", async () => {
    await fc.assert(fc.asyncProperty(
      fc.integer({ max: 200, min: 1 }),
      fc.string({ maxLength: 120, unit: "grapheme" }),
      fc.string({ maxLength: 300, unit: "grapheme" }),
      fc.integer({ max: 4_000_000, min: 0 }),
      async (columns, title, detail, elapsed) => {
        const { stream, writes } = screen({ columns });
        const step = controlledStep();
        let now = 0;
        const running = createProgressReporter({ clock: () => now, log: memoryLog().log, stream }).step(title, step.run);
        step.update(detail);
        now = elapsed;
        await vi.advanceTimersByTimeAsync(400);
        for (const write of writes) {
          expect(write).not.toContain("\n");
          expect([...stripVTControlCharacters(write).replaceAll("\r", "")].length).toBeLessThan(Math.max(2, columns));
        }
        step.finish();
        await running;
      },
    ), { numRuns: 100 });
  });

  it("redraws the live line after a notice was printed over it", async () => {
    const { log } = memoryLog();
    const { stream, writes } = screen({ columns: 80 });
    const step = controlledStep();
    const running = createProgressReporter({ log, stream }).step("Жду сертификат", step.run);
    createTerminalOutput({ log, stream }).warning("Telegram пока не отвечает");
    const before = writes.length;
    await vi.advanceTimersByTimeAsync(1_200);
    expect(writes.slice(before).join("")).toContain("Жду сертификат");
    step.finish();
    await running;
  });

  it("returns the live line to the outer step when the inner one ends", async () => {
    const { stream, text, writes } = screen({ columns: 80 });
    const outer = controlledStep();
    const inner = controlledStep();
    const reporter = createProgressReporter({ env: { NO_COLOR: "1" }, log: memoryLog().log, stream });
    const outerRun = reporter.step("Внешний", outer.run);
    const innerRun = reporter.step("Внутренний", inner.run);
    inner.finish();
    await innerRun;
    expect(writes.at(-1)).toContain("Внешний");
    outer.finish();
    await outerRun;
    expect(permanentLines(text())).toEqual([
      expect.stringMatching(/^✓ Внутренний/u), expect.stringMatching(/^✓ Внешний/u), "",
    ]);
  });

  it("prints plain sparse lines when the output is not a terminal", async () => {
    const { stream, text } = screen(null);
    const step = controlledStep();
    const running = createProgressReporter({ log: memoryLog().log, stream }).step("Скачиваю", step.run);
    for (let second = 1; second <= 25; second += 1) {
      step.update(`${second} МБ`);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    step.finish();
    await running;

    expect(text()).not.toMatch(/[\r\u001b]/u);
    const lines = text().trimEnd().split("\n");
    expect(lines).toHaveLength(4);
    expect(lines.at(-1)).toBe("✓ Скачиваю (25 с)");
  });
});
