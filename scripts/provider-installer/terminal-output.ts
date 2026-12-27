/**
 * What the person sees while the installer works: plain lines, one live step line, failures.
 *
 * Exports:
 * - `createTerminalOutput`: `InstallerOutput` over a terminal or a plain stream.
 * - `createProgressReporter`: `ProgressReporter`; one live line on a terminal, sparse lines elsewhere.
 * - `formatFailure`: an error as a person reads it; also used by the command router.
 * - `printableText`: removes terminal control sequences from text that came from outside.
 * - `terminalWidth`: usable column count of a stream.
 *
 * Key constructs:
 * - `openScreen`: colours, cursor control and the loss of the terminal in one place. A lost terminal
 *   (closed SSH session) is logged once and never breaks the installation running behind it.
 */
import type { Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import type { InstallerOutput, InstallLog, ProgressReporter, StepHandle } from "./contracts.js";
import { describeError } from "./errors.js";

/** 200 ms is the five refreshes a second the eye accepts as live without flooding a slow SSH link. */
const LIVE_REFRESH_MS = 200;
/** A line written by someone else over the live one is repaired within this time. */
const LIVE_REPAINT_MS = 1_000;
const ELAPSED_VISIBLE_AFTER_MS = 5_000;
/** Pace of details in the log, and on the screen when it is not a terminal. */
const DETAIL_INTERVAL_MS = 10_000;
/** A pseudo-terminal without a configured size reports zero columns. */
const UNSIZED_TERMINAL_COLUMNS = 80;

const CLEAR_LINE = "\r\u001b[K";
// A window title and other commands with a text of their own, closed or cut off. Node takes them out only since a
// later 24.x and before that leaves the words of a title that is not Latin.
const OPERATING_SYSTEM_COMMAND = /\u001b\][^\u0007\u001b\n]*(?:\u0007|\u001b\\|(?=\n)|$)/gu;
const STYLES = { bold: 1, green: 32, red: 31, yellow: 33 } as const;
type Style = keyof typeof STYLES;

export type TerminalStream = Writable & { readonly columns?: number; readonly isTTY?: boolean };

interface ScreenDependencies {
  readonly env?: NodeJS.ProcessEnv;
  readonly log: InstallLog;
  readonly stream: TerminalStream;
}

interface Screen {
  readonly live: boolean;
  readonly paint: (text: string, style: Style) => string;
  readonly write: (text: string) => void;
}

/** Keeps line breaks and tabs; colours, cursor moves and other control bytes are dropped. */
export function printableText(text: string): string {
  return stripVTControlCharacters(text.replace(OPERATING_SYSTEM_COMMAND, ""))
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, "");
}

export function terminalWidth(stream: { readonly columns?: number }): number {
  return stream.columns !== undefined && stream.columns > 0 ? stream.columns : UNSIZED_TERMINAL_COLUMNS;
}

function openScreen({ env = process.env, log, stream }: ScreenDependencies): Screen {
  let lost = false;
  stream.on("error", (error: Error) => {
    if (lost) return;
    lost = true;
    log.write("TERMINAL_OUTPUT_LOST", { error });
  });
  const live = stream.isTTY === true;
  // https://no-color.org: any non-empty value switches colours off.
  const coloured = live && !env.NO_COLOR;
  return {
    live,
    paint: (text, style) => coloured ? `\u001b[${STYLES[style]}m${text}\u001b[0m` : text,
    write: (text) => {
      if (!lost) stream.write(text);
    },
  };
}

function indentFollowingLines(text: string): string {
  return printableText(text).trim().replace(/\n\s*/gu, "\n  ");
}

/** The cross, every known cause, the code as a support reference, the next action, the log file. */
export function formatFailure(error: unknown, logPath?: string): string {
  const { code, explanations, hint } = describeError(error);
  const lines = [`✗ ${explanations.map(indentFollowingLines).join("\n  ")} (${code})`];
  if (hint !== undefined) lines.push(`  Что сделать: ${indentFollowingLines(hint)}`);
  if (logPath !== undefined) lines.push(`  Подробности: ${logPath}`);
  return lines.join("\n");
}

export function createTerminalOutput(dependencies: ScreenDependencies): InstallerOutput {
  const { log } = dependencies;
  const screen = openScreen(dependencies);
  // A step may be drawing its live line right now: the notice replaces it, the next refresh redraws it.
  const line = (text: string): void => screen.write(`${screen.live ? CLEAR_LINE : ""}${text}\n`);

  return {
    failure: (error) => {
      log.write("SCREEN_FAILURE", { error });
      const [first = "", ...rest] = formatFailure(error, log.path).split("\n");
      line([screen.paint(first, "red"), ...rest].join("\n"));
    },
    heading: (text) => {
      log.write("SCREEN_HEADING", { text });
      line(`\n${screen.paint(printableText(text), "bold")}`);
    },
    info: (text) => {
      log.write("SCREEN_INFO", { text });
      line(printableText(text));
    },
    success: (text) => {
      log.write("SCREEN_SUCCESS", { text });
      line(`${screen.paint("✓", "green")} ${printableText(text)}`);
    },
    warning: (text) => {
      log.write("SCREEN_WARNING", { text });
      line(`${screen.paint("!", "yellow")} ${printableText(text)}`);
    },
  };
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1_000);
  if (seconds < 1) return "меньше 1 с";
  if (seconds < 60) return `${seconds} с`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} мин ${seconds % 60} с`;
  return `${Math.floor(minutes / 60)} ч ${minutes % 60} мин`;
}

function truncate(text: string, width: number): string {
  const characters = [...text];
  if (characters.length <= width) return text;
  return width < 1 ? "" : `${characters.slice(0, width - 1).join("")}…`;
}

interface RunningStep {
  detail: string;
  notedAt: number;
  notedDetail: string;
  paintedAt: number;
  paintedLine: string;
  readonly startedAt: number;
  readonly title: string;
}

/**
 * Steps may be nested or run side by side: the live line belongs to the latest one still running.
 * Questions must not be asked inside a step, the live line would be drawn over the typed answer.
 */
export function createProgressReporter(
  dependencies: ScreenDependencies & { /** Monotonic milliseconds. */ readonly clock?: () => number },
): ProgressReporter {
  const { clock = () => performance.now(), log, stream } = dependencies;
  const screen = openScreen(dependencies);
  const running: RunningStep[] = [];

  function paintLive(step: RunningStep): void {
    const now = clock();
    const elapsed = now - step.startedAt;
    const suffix = elapsed >= ELAPSED_VISIBLE_AFTER_MS ? ` · ${formatDuration(elapsed)}` : "";
    const body = step.detail === "" ? `${step.title}…` : `${step.title}: ${step.detail}`;
    // The last column stays free: a character there makes some terminals wrap and leave a ghost line.
    const width = terminalWidth(stream) - 1;
    const text = truncate(`${truncate(`• ${body}`, Math.max(0, width - suffix.length))}${suffix}`, width);
    if (text === step.paintedLine && now - step.paintedAt < LIVE_REPAINT_MS) return;
    step.paintedLine = text;
    step.paintedAt = now;
    screen.write(`${CLEAR_LINE}${text}`);
  }

  function refresh(step: RunningStep): void {
    if (screen.live && running.at(-1) === step) paintLive(step);
    if (step.detail === step.notedDetail || clock() - step.notedAt < DETAIL_INTERVAL_MS) return;
    step.notedDetail = step.detail;
    step.notedAt = clock();
    log.write("STEP_PROGRESS", { detail: step.detail, title: step.title });
    if (!screen.live) screen.write(`  ${step.detail} · ${formatDuration(clock() - step.startedAt)}\n`);
  }

  function finish(step: RunningStep, mark: string): number {
    const durationMs = Math.round(clock() - step.startedAt);
    running.splice(running.indexOf(step), 1);
    screen.write(`${screen.live ? CLEAR_LINE : ""}${mark} ${step.title} (${formatDuration(durationMs)})\n`);
    const covered = running.at(-1);
    if (covered && screen.live) {
      covered.paintedLine = "";
      paintLive(covered);
    }
    return durationMs;
  }

  return {
    step: async <T>(title: string, run: (step: StepHandle) => Promise<T>): Promise<T> => {
      const startedAt = clock();
      const step: RunningStep = {
        detail: "",
        notedAt: startedAt,
        notedDetail: "",
        paintedAt: startedAt,
        paintedLine: "",
        startedAt,
        title: printableText(title).replace(/\s+/gu, " ").trim(),
      };
      running.push(step);
      log.write("STEP_STARTED", { title });
      if (screen.live) paintLive(step);
      else screen.write(`${step.title}…\n`);
      const timer = setInterval(() => refresh(step), LIVE_REFRESH_MS);
      // The clock on the screen is decoration: it must not keep a finished process alive.
      timer.unref();
      try {
        const result = await run({
          update: (detail) => {
            step.detail = printableText(detail).replace(/\s+/gu, " ").trim();
          },
        });
        log.write("STEP_COMPLETED", { durationMs: finish(step, screen.paint("✓", "green")), title });
        return result;
      } catch (error) {
        const durationMs = finish(step, screen.paint("✗", "red"));
        log.write("STEP_FAILED", { durationMs, error, lastDetail: step.detail, title });
        throw error;
      } finally {
        clearInterval(timer);
      }
    },
  };
}
