/**
 * Questions to a person in a terminal.
 *
 * Exports:
 * - `createTerminalPrompts`: `PromptAdapter` over a TTY plus `close`.
 *
 * Key constructs:
 * - `ask`: one question until it has a valid answer; a wrong one costs a line of explanation, never
 *   the installation.
 * - `readLine`: holds the keyboard only while the question is open. Between questions the terminal is
 *   in its normal mode, so Ctrl+C stops long work and a failed program ends instead of hanging.
 * - `discardTypedAhead`: Enter pressed out of impatience during a long step must not answer the
 *   question that appears after it.
 */
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { Readable } from "node:stream";

import type {
  InstallLog,
  PromptAdapter,
  PromptOption,
  SearchOption,
} from "./contracts.js";
import { InstallerError } from "./errors.js";
import { printableText, terminalWidth, type TerminalStream } from "./terminal-output.js";

const MAXIMUM_SEARCH_MATCHES = 15;
const CTRL_C = "\u0003";

/**
 * Whole words and first letters in both languages, plus the same keys pressed in the wrong keyboard
 * layout: "lf" is "да", "ytn" is "нет", "нуы" is "yes". Where one letter means both ("y" is also the
 * key of "н"), the letter itself wins.
 */
const YES_ANSWERS: ReadonlySet<string> = new Set(["да", "д", "yes", "y", "lf", "l", "нуы"]);
const NO_ANSWERS: ReadonlySet<string> = new Set(["нет", "н", "no", "n", "ytn", "тщ", "т"]);

/** Invisible characters that come along with a value copied from a chat or a web page. */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu;
/** Markers a terminal puts around pasted text, when they reach us as text. */
const PASTE_MARKERS = /\u001b?\[20[01]~/gu;

export type TerminalInput = Readable & {
  readonly isTTY?: boolean;
  readonly ref?: () => unknown;
  readonly setRawMode?: (enabled: boolean) => unknown;
  readonly unref?: () => unknown;
};

export interface TerminalPromptOptions {
  /** Receives questions, choices and refusals; typed text is never written, secrets are redacted. */
  readonly log?: InstallLog;
}

/** `remark` explains what was wrong, or shows more of the list, before the same question is repeated. */
type Verdict<T> = { readonly answer: T } | { readonly remark: string };

type Validate = (value: string) => Promise<string | null> | string | null;

function cancelled(cause?: unknown): InstallerError {
  return new InstallerError("OSINARA_INSTALL_CANCELLED", "Ввод прерван, программа остановлена", {
    ...(cause === undefined ? {} : { cause }),
    hint: "Чтобы продолжить, запустите ту же команду ещё раз.",
  });
}

function cleanAnswer(line: string): string {
  return line.replace(PASTE_MARKERS, "").replace(INVISIBLE_CHARACTERS, "").trim();
}

/** A question mark or a full stop already ends the question; otherwise a colon invites the answer. */
function promptEnd(text: string): string {
  return /[?.!:]$/u.test(text) ? `${text} ` : `${text}: `;
}

function parseNumber(answer: string): number | undefined {
  const digits = /^(\d+)[.)]?$/u.exec(answer)?.[1];
  return digits === undefined ? undefined : Number(digits);
}

function requireUsableOptions(usable: boolean): void {
  if (usable) return;
  throw new InstallerError(
    "OSINARA_INSTALL_PROMPT_OPTIONS_INVALID",
    "Программа не смогла составить список вариантов для вопроса",
    { hint: "Это ошибка в самой программе. Сообщите о ней разработчикам Osinara." },
  );
}

export function createTerminalPrompts(
  input: TerminalInput = process.stdin,
  output: TerminalStream = process.stdout,
  options: TerminalPromptOptions = {},
): PromptAdapter & { close: () => void } {
  if (!input.isTTY || !output.isTTY) {
    throw new InstallerError(
      "OSINARA_INSTALL_INTERACTIVE_TERMINAL_REQUIRED",
      "Программа задаёт вопросы, а отвечать на них здесь негде: ввод идёт не из окна терминала",
      {
        hint: "Откройте терминал сервера и запустите команду там. Если подключаетесь одной строкой "
          + "через ssh, добавьте ключ -t: ssh -t пользователь@сервер \"команда\".",
      },
    );
  }
  const { log } = options;
  let closed = false;
  let abandonQuestion: ((cause?: Error) => void) | undefined;

  /** Resolves when everything typed before this moment has been read and dropped. */
  async function discardTypedAhead(): Promise<void> {
    let interrupted = false;
    const drop = (chunk: Buffer | string): void => {
      interrupted ||= chunk.toString().includes(CTRL_C);
    };
    input.on("data", drop);
    input.resume();
    // The first pass of the event loop starts the read, the second one delivers what was waiting.
    for (let pass = 0; pass < 2; pass += 1) {
      await new Promise<void>((resolve) => void setImmediate(resolve));
    }
    input.off("data", drop);
    if (interrupted) throw cancelled();
  }

  /**
   * Draws `*` for every character the line editor holds. Only the count is visible, so any edit in
   * the middle looks the same as one at the end.
   */
  function createMask(prompt: string): (length: number) => void {
    const promptLength = [...prompt].length;
    let shown = 0;
    return (length) => {
      if (length >= shown) {
        output.write("*".repeat(length - shown));
      } else {
        const rowsAbove = Math.floor((promptLength + shown - 1) / terminalWidth(output));
        const up = rowsAbove > 0 ? `\u001b[${rowsAbove}A` : "";
        output.write(`${up}\r\u001b[J${prompt}${"*".repeat(length)}`);
      }
      shown = length;
    };
  }

  async function readLine(prompt: string, masked: boolean): Promise<string> {
    if (closed || input.destroyed || input.readableEnded) throw cancelled();
    let lossCause: Error | undefined;
    const onLoss = (error: Error): void => {
      lossCause ??= error;
      abandonQuestion?.(error);
    };
    input.on("error", onLoss);
    output.on("error", onLoss);
    input.ref?.();
    try {
      input.setRawMode?.(true);
      await discardTypedAhead();
      if (closed || lossCause || input.destroyed || input.readableEnded) throw cancelled(lossCause);

      return await new Promise<string>((resolve, reject) => {
        const editor = createInterface({
          historySize: 0,
          input,
          output: masked ? new Writable({ write: (_chunk, _encoding, done) => done() }) : output,
          prompt: masked ? "" : prompt,
          terminal: true,
        });
        const mask = createMask(prompt);
        let settled = false;
        // The Enter that ends the question reaches this listener too, with the line already emptied.
        const showMask = (): void => {
          if (!settled) mask([...editor.line].length);
        };
        const settle = (finish: () => void): void => {
          if (settled) return;
          settled = true;
          abandonQuestion = undefined;
          input.off("keypress", showMask);
          editor.close();
          finish();
        };
        const cancel = (cause?: Error): void => settle(() => {
          if (cause === undefined) output.write("\n");
          reject(cancelled(cause));
        });
        abandonQuestion = cancel;
        editor.on("line", (line) => settle(() => {
          if (masked) output.write("\n");
          resolve(line);
        }));
        editor.on("SIGINT", () => cancel());
        // Ctrl+D on an empty line and a closed terminal both end here.
        editor.on("close", () => cancel());
        // The editor repeats a read error of the input as its own; unheard, it would crash the program.
        editor.on("error", cancel);
        if (masked) {
          output.write(prompt);
          input.on("keypress", showMask);
        } else {
          editor.prompt();
        }
      });
    } finally {
      input.pause();
      input.setRawMode?.(false);
      input.unref?.();
      input.off("error", onLoss);
      output.off("error", onLoss);
    }
  }

  async function ask<T>(question: {
    readonly judge: (answer: string) => Promise<Verdict<T>> | Verdict<T>;
    readonly masked?: boolean;
    readonly message: string;
    readonly prompt: string;
  }): Promise<T> {
    // Lines above the last one are shown once; only the last one is repeated with each attempt.
    if (closed) throw cancelled();
    const lines = question.prompt.split("\n");
    const prompt = lines.pop() ?? "";
    output.write(`\n${lines.map((line) => `${line}\n`).join("")}`);
    for (;;) {
      let line: string;
      try {
        line = await readLine(prompt, question.masked === true);
      } catch (error) {
        log?.write("QUESTION_CANCELLED", { error, question: question.message });
        throw error;
      }
      const verdict = await question.judge(cleanAnswer(line));
      if ("answer" in verdict) return verdict.answer;
      output.write(`${verdict.remark}\n`);
    }
  }

  /**
   * While a key is checked the terminal must not echo: people paste it again when nothing seems to
   * happen, and it would stay on the screen in plain text. Ctrl+C has to be read by hand then.
   */
  function muteDuring(work: Promise<string | null>): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const drop = (chunk: Buffer | string): void => {
        if (chunk.toString().includes(CTRL_C)) finish(() => reject(cancelled()));
      };
      const finish = (settle: () => void): void => {
        input.off("data", drop);
        abandonQuestion = undefined;
        input.pause();
        input.setRawMode?.(false);
        input.unref?.();
        settle();
      };
      input.ref?.();
      input.setRawMode?.(true);
      input.on("data", drop);
      input.resume();
      abandonQuestion = (cause) => finish(() => reject(cancelled(cause)));
      work.then((remark) => finish(() => resolve(remark)), (error: unknown) => finish(() => reject(error)));
    });
  }

  async function validateVisibly(answer: string, validate: Validate, masked: boolean): Promise<string | null> {
    const pending = validate(answer);
    if (pending === null || typeof pending === "string") return pending;
    output.write("Проверяю…");
    try {
      return await (masked ? muteDuring(pending) : pending);
    } finally {
      output.write("\r\u001b[K");
    }
  }

  function askForText(
    message: string,
    masked: boolean,
    settings: { readonly optional?: boolean; readonly skipMeaning?: string; readonly validate?: Validate },
  ): Promise<string> {
    const { optional = false, skipMeaning = "пропустить", validate } = settings;
    return ask({
      judge: async (answer): Promise<Verdict<string>> => {
        if (answer === "") {
          if (!optional) return { remark: "Здесь нужен ответ. Введите значение и нажмите Enter." };
          log?.write("QUESTION_SKIPPED", { question: message });
          return { answer };
        }
        if (masked) log?.redact(answer);
        const remark = validate ? await validateVisibly(answer, validate, masked) : null;
        if (remark === null) {
          log?.write("QUESTION_ANSWERED", { question: message });
          return { answer };
        }
        // A remark about plain text may quote it, and a key pasted into the wrong question is plain text.
        log?.write("QUESTION_REFUSED", { question: message, ...(masked ? { remark } : {}) });
        return { remark };
      },
      masked,
      message,
      prompt: promptEnd(optional ? `${message} (Enter — ${skipMeaning})` : message),
    });
  }

  function chosen<T>(message: string, answer: T): Verdict<T> {
    log?.write("QUESTION_ANSWERED", { answer, question: message });
    return { answer };
  }

  return {
    close: () => {
      closed = true;
      abandonQuestion?.();
    },
    confirm: (message, { defaultAnswer } = {}) => {
      const choices = defaultAnswer === undefined ? "да/нет" : defaultAnswer ? "Д/н" : "д/Н";
      return ask({
        judge: (answer): Verdict<boolean> => {
          const word = answer.toLowerCase();
          if (word === "" && defaultAnswer !== undefined) return chosen(message, defaultAnswer);
          if (YES_ANSWERS.has(word)) return chosen(message, true);
          if (NO_ANSWERS.has(word)) return chosen(message, false);
          return { remark: "Ответ не распознан. Введите «да» или «нет» и нажмите Enter." };
        },
        message,
        prompt: `${message} [${choices}]: `,
      });
    },
    secret: (message, settings = {}) => askForText(message, true, settings),
    select: async <T extends string>(
      message: string,
      list: readonly PromptOption<T>[],
      { defaultValue }: { readonly defaultValue?: T } = {},
    ): Promise<T> => {
      const defaultIndex = list.findIndex((option) => option.value === defaultValue);
      requireUsableOptions(list.length > 0 && (defaultValue === undefined || defaultIndex !== -1));
      const rows = list.map((option, index) =>
        `${String(index + 1).padStart(3)}. ${printableText(option.label)}${index === defaultIndex ? " (по умолчанию)" : ""}`);
      const range = `от 1 до ${list.length}`;
      return await ask({
        judge: (answer): Verdict<T> => {
          const number = answer === "" && defaultIndex !== -1 ? defaultIndex + 1 : parseNumber(answer);
          const option = number === undefined ? undefined : list[number - 1];
          return option
            ? chosen(message, option.value)
            : { remark: `Нужен номер варианта из списка: число ${range}.` };
        },
        message,
        prompt: [
          promptEnd(message).trimEnd(),
          ...rows,
          `Номер ${range}${defaultIndex === -1 ? "" : ` [${defaultIndex + 1}]`}: `,
        ].join("\n"),
      });
    },
    searchSelect: async <T extends string>(message: string, { all, recommended, recommendedTitle }: {
      readonly all: readonly SearchOption<T>[];
      readonly recommended: readonly SearchOption<T>[];
      readonly recommendedTitle: string;
    }): Promise<T> => {
      requireUsableOptions(all.length > 0 || recommended.length > 0);
      // An option keeps the number it was first shown with, and a number is never given out twice:
      // whatever list on the screen the person looks at, its numbers are valid.
      const shown: T[] = [];
      const row = (option: SearchOption<T>): string => {
        if (!shown.includes(option.value)) shown.push(option.value);
        const note = option.note === undefined ? "" : ` — ${option.note}`;
        const number = String(shown.indexOf(option.value) + 1).padStart(3);
        return `${number}. ${printableText(`${option.label}${note}`)}`;
      };
      const search = (query: string): string => {
        const words = query.toLowerCase().split(/\s+/u);
        const matches = all.filter((option) => {
          const text = `${option.label} ${option.value}`.toLowerCase();
          return words.every((word) => text.includes(word));
        });
        if (matches.length === 0) {
          return `По запросу «${query}» ничего не нашлось. Попробуйте короче, например одно слово из названия.`;
        }
        // A full name may also be the beginning of many longer ones and would drown among them.
        const isExact = (option: SearchOption<T>): boolean =>
          [option.label, option.value].some((name) => name.toLowerCase() === query.toLowerCase());
        const ordered = [...matches.filter(isExact), ...matches.filter((option) => !isExact(option))];
        const hidden = matches.length - MAXIMUM_SEARCH_MATCHES;
        return [
          "Нашлось:",
          ...ordered.slice(0, MAXIMUM_SEARCH_MATCHES).map(row),
          ...(hidden > 0 ? [`     …и ещё ${hidden}, уточните название`] : []),
        ].join("\n");
      };
      const recommendedRows = recommended.map(row);
      return await ask({
        judge: (answer): Verdict<T> => {
          if (answer === "") return { remark: "Введите номер из списка или часть названия и нажмите Enter." };
          const number = parseNumber(answer);
          if (number === undefined) return { remark: search(answer) };
          const value = shown[number - 1];
          return value === undefined
            ? { remark: `Номера ${number} в списке нет. Введите номер из списка или часть названия.` }
            : chosen(message, value);
        },
        message,
        prompt: [
          promptEnd(message).trimEnd(),
          ...(recommendedRows.length > 0 ? [`${recommendedTitle}:`, ...recommendedRows] : []),
          ...(all.length > recommended.length
            ? [`Всего вариантов: ${all.length}. Чтобы найти другой, введите часть названия.`]
            : []),
          "Номер или часть названия: ",
        ].join("\n"),
      });
    },
    text: (message, settings = {}) => askForText(message, false, settings),
  };
}
