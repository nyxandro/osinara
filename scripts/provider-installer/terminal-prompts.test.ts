/**
 * Interactive terminal prompt tests.
 *
 * Constructs covered:
 * - `createTerminalPrompts`: a wrong answer repeats the question, secrets are masked and redacted,
 *   lists are numbered without ambiguity, an interrupted question rejects with a stable code.
 * - The keyboard is released between questions; proven on a real process in a pseudo-terminal.
 */
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { PassThrough } from "node:stream";
import { stripVTControlCharacters } from "node:util";

import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import type { InstallLog, SearchOption } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { createTerminalPrompts } from "./terminal-prompts.js";

const ENTER = "\r";
const CTRL_C = "\u0003";
const CTRL_D = "\u0004";
const CTRL_U = "\u0015";
const BACKSPACE = "\u007f";

type Reply = string | ((screenSinceLastReply: string) => string);

/** A terminal with a person who types the next reply each time the cursor waits after `: ` or `? `. */
function terminal(replies: readonly Reply[], { columns = 80 }: { columns?: number } = {}) {
  const input = Object.assign(new PassThrough(), {
    isTTY: true,
    raw: false,
    setRawMode(enabled: boolean) {
      this.raw = enabled;
      return this;
    },
  });
  const output = Object.assign(new PassThrough(), { columns, isTTY: true });
  const queue = [...replies];
  let text = "";
  let answeredUpTo = 0;
  let scheduled = false;
  output.on("data", (chunk: Buffer) => {
    text += chunk.toString();
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      const fresh = stripVTControlCharacters(text).slice(answeredUpTo);
      if (!/[:?] $/u.test(fresh)) return;
      const reply = queue.shift();
      if (reply === undefined) return;
      answeredUpTo = stripVTControlCharacters(text).length;
      input.write(typeof reply === "string" ? reply : reply(fresh));
    });
  });
  return { input, output, screen: () => stripVTControlCharacters(text), unused: queue };
}

function person(replies: readonly Reply[], settings?: { columns?: number; log?: InstallLog }) {
  const tty = terminal(replies, settings);
  return { ...tty, prompts: createTerminalPrompts(tty.input, tty.output, { log: settings?.log }) };
}

function memoryLog() {
  const secrets: string[] = [];
  const written: unknown[] = [];
  const log: InstallLog = {
    path: "/var/log/osinara-install.log",
    redact: (secret) => void secrets.push(secret),
    write: (event, details) => void written.push({ details, event }),
  };
  return { log, secrets, text: () => JSON.stringify(written) };
}

describe("terminal prompts: where they can run", () => {
  it("refuses to read answers from a pipe and says what to do", () => {
    let refusal: unknown;
    try {
      createTerminalPrompts(new PassThrough(), new PassThrough());
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toMatchObject({ code: "OSINARA_INSTALL_INTERACTIVE_TERMINAL_REQUIRED" });
    expect((refusal as InstallerError).hint).toBeTruthy();
  });
});

describe("terminal prompts: text", () => {
  it("repeats the question until the answer is given and valid", async () => {
    const { prompts, screen, unused } = person([ENTER, `плохо${ENTER}`, `  bot.example.com ${ENTER}`]);
    const validate = vi.fn((value: string) => value.includes(".") ? null : "Это не похоже на домен.");

    await expect(prompts.text("Домен", { validate })).resolves.toBe("bot.example.com");

    expect(validate.mock.calls).toEqual([["плохо"], ["bot.example.com"]]);
    expect(screen()).toContain("Это не похоже на домен.");
    expect(unused).toEqual([]);
  });

  it("lets an optional question be skipped without validating emptiness", async () => {
    const validate = vi.fn(() => "никогда");
    await expect(person([ENTER]).prompts.text("Домен", { optional: true, validate })).resolves.toBe("");
    expect(validate).not.toHaveBeenCalled();
  });

  it("drops invisible characters copied along with the value", async () => {
    const { prompts } = person([`\u200bbot.exa\u00admple.com\ufeff${ENTER}`]);
    await expect(prompts.text("Домен")).resolves.toBe("bot.example.com");
  });

  it("passes a failure of the check itself to the caller", async () => {
    const failure = new InstallerError("OSINARA_TEST", "Проверить не удалось");
    const { prompts } = person([`значение${ENTER}`]);
    await expect(prompts.text("Домен", { validate: () => Promise.reject(failure) })).rejects.toBe(failure);
  });

  it("does not take Enter pressed during earlier work as the answer", async () => {
    const { input, prompts } = person([`нет${ENTER}`]);
    input.write(`${ENTER}${ENTER}да${ENTER}`);
    await expect(prompts.confirm("Продолжить?", { defaultAnswer: true })).resolves.toBe(false);
  });
});

describe("terminal prompts: secret", () => {
  it("shows one star per character and never the value", async () => {
    const { log, secrets, text } = memoryLog();
    const { prompts, screen } = person([`top-secret${ENTER}`], { log });

    await expect(prompts.secret("Ключ")).resolves.toBe("top-secret");

    expect(screen().trim()).toBe(`Ключ: ${"*".repeat(10)}`);
    expect(secrets).toEqual(["top-secret"]);
    expect(text()).not.toContain("top-secret");
  });

  it("accepts a paste with its markers, spaces and a line break", async () => {
    const { prompts } = person([`\u001b[200~  sk-abc \u001b[201~\r\n`, `next${ENTER}`]);
    await expect(prompts.secret("Ключ")).resolves.toBe("sk-abc");
    // The rest of the line break must not answer the following question.
    await expect(prompts.secret("Второй ключ")).resolves.toBe("next");
  });

  it("supports erasing one character and the whole line", async () => {
    const { prompts } = person([`wrong${CTRL_U}goodX${BACKSPACE}${ENTER}`]);
    await expect(prompts.secret("Ключ")).resolves.toBe("good");
  });

  it("erases stars on every row the long value took", async () => {
    const tty = terminal([`${"x".repeat(45)}${CTRL_U}ok${ENTER}`], { columns: 20 });
    let raw = "";
    tty.output.on("data", (chunk: Buffer) => {
      raw += chunk.toString();
    });
    await expect(createTerminalPrompts(tty.input, tty.output).secret("Ключ")).resolves.toBe("ok");
    // "Ключ: " and 45 stars take 51 columns, three rows of twenty: the cursor goes two rows up.
    expect(raw).toContain("\u001b[2A");
  });

  it("checks a key while the person watches and asks again when it is rejected", async () => {
    const { log, secrets } = memoryLog();
    const { input, prompts, screen } = person([`bad-key-1${ENTER}`, `good-key-2${ENTER}`], { log });
    const rawDuringCheck: boolean[] = [];

    const answer = prompts.secret("Ключ", {
      validate: async (value) => {
        rawDuringCheck.push(input.raw);
        // Registered before the check, so a failed request that quotes the key is already covered.
        expect(secrets).toContain(value);
        await Promise.resolve();
        return value === "good-key-2" ? null : "Поставщик не принял ключ.";
      },
    });

    await expect(answer).resolves.toBe("good-key-2");
    expect(screen()).toContain("Проверяю…");
    expect(screen()).toContain("Поставщик не принял ключ.");
    // Ctrl+C has to interrupt a slow check, so the keyboard is free meanwhile.
    expect(rawDuringCheck).toEqual([false, false]);
  });
});

describe("terminal prompts: confirm", () => {
  it.each([
    ["да", true], ["ДА", true], ["Д", true], ["yes", true], ["Y", true], ["lf", true], ["L", true], ["нуы", true],
    ["нет", false], ["Н", false], ["No", false], ["n", false], ["ytn", false], ["тщ", false], ["т", false],
  ])("understands %s", async (typed, expected) => {
    await expect(person([`${typed}${ENTER}`]).prompts.confirm("Поставить Docker?")).resolves.toBe(expected);
  });

  it.each([true, false])("takes the default %s on Enter", async (defaultAnswer) => {
    await expect(person([ENTER]).prompts.confirm("Продолжить?", { defaultAnswer })).resolves.toBe(defaultAnswer);
  });

  it("asks again when Enter has no meaning or the word is unknown", async () => {
    const { prompts, unused } = person([ENTER, `возможно${ENTER}`, `да${ENTER}`]);
    await expect(prompts.confirm("Продолжить?")).resolves.toBe(true);
    expect(unused).toEqual([]);
  });
});

describe("terminal prompts: select", () => {
  const options = [{ label: "Первый", value: "first" }, { label: "Второй", value: "second" }] as const;

  it("repeats the question on anything but a number from the list", async () => {
    const { prompts, unused } = person(
      ["0", "3", "1.5", "второй", ""].map((typed) => `${typed}${ENTER}`).concat(`2${ENTER}`),
    );
    await expect(prompts.select("Способ", options)).resolves.toBe("second");
    expect(unused).toEqual([]);
  });

  it("takes the marked default on Enter", async () => {
    const { prompts, screen } = person([ENTER]);
    await expect(prompts.select("Способ", options, { defaultValue: "second" })).resolves.toBe("second");
    expect(screen()).toMatch(/2\. Второй.*по умолчанию/u);
    expect(screen()).not.toMatch(/1\. Первый.*по умолчанию/u);
  });

  it("does not ask a question nobody can answer", async () => {
    await expect(person([]).prompts.select("Способ", [])).rejects.toMatchObject({
      code: "OSINARA_INSTALL_PROMPT_OPTIONS_INVALID",
    });
  });
});

describe("terminal prompts: search in a long list", () => {
  const all: SearchOption<string>[] = Array.from({ length: 40 }, (_unused, index) => ({
    label: `Qwen ${index}`,
    value: `vendor/qwen-${index}`,
  }));
  all.push({ label: "GPT-5", note: "видит картинки", value: "openai/gpt-5" });
  const lists = { all, recommended: [all[40]!, all[7]!], recommendedTitle: "Советуем" };

  /** Reads the number printed next to a label, the way a person does. */
  const numberOf = (label: string) => (screen: string): string => {
    const row = screen.split("\n")
      .filter((line) => line.replace(/ — .*/u, "").trimEnd().endsWith(`. ${label}`))
      .at(-1);
    return `${/\d+/u.exec(row ?? "")?.[0] ?? "строки нет"}${ENTER}`;
  };

  it("picks a recommended option by its number", async () => {
    await expect(person([`2${ENTER}`]).prompts.searchSelect("Модель", lists)).resolves.toBe("vendor/qwen-7");
  });

  it("searches labels and values in any case and picks by the shown number", async () => {
    const { prompts, screen } = person([`VENDOR 39${ENTER}`, numberOf("Qwen 39")]);
    await expect(prompts.searchSelect("Модель", lists)).resolves.toBe("vendor/qwen-39");
    expect(screen()).not.toContain("Qwen 38");
  });

  it("shows fifteen matches and how many more there are", async () => {
    let found = "";
    const { prompts } = person([`qwen${ENTER}`, (screen) => {
      found = screen;
      return `1${ENTER}`;
    }]);
    // The number of the recommended list is still valid after a search.
    await expect(prompts.searchSelect("Модель", lists)).resolves.toBe("openai/gpt-5");
    expect(found.match(/\d+\. Qwen/gu)).toHaveLength(15);
    expect(found).toMatch(/ещё 25/u);
  });

  it("puts a full name first even when it begins many longer names", async () => {
    const crowded = [
      ...Array.from({ length: 30 }, (_unused, index) => ({ label: `GPT-5 v${index}`, value: `gpt-5-v${index}` })),
      { label: "GPT-5", value: "gpt-5" },
    ];
    const { prompts } = person([`gpt-5${ENTER}`, numberOf("GPT-5")]);
    await expect(prompts.searchSelect("Модель", { all: crowded, recommended: [], recommendedTitle: "" }))
      .resolves.toBe("gpt-5");
  });

  it("asks again when nothing matches, on Enter and on an unknown number", async () => {
    const { prompts, unused } = person([`клод${ENTER}`, ENTER, `99${ENTER}`, `1${ENTER}`]);
    await expect(prompts.searchSelect("Модель", lists)).resolves.toBe("openai/gpt-5");
    expect(unused).toEqual([]);
  });

  it("gives every number on the screen exactly one meaning, whatever was searched before", async () => {
    const catalog = fc.uniqueArray(fc.stringMatching(/^[abc]{1,4}$/u), { maxLength: 40, minLength: 1 });
    const queries = fc.array(fc.stringMatching(/^[abc]{1,2}$/u), { maxLength: 5 });
    await fc.assert(fc.asyncProperty(catalog, queries, fc.nat(), async (values, searches, pick) => {
      const options = values.map((value) => ({ label: `<${value}>`, value }));
      let expected = "";
      const choose = (): string => {
        const rows = [...tty.screen().matchAll(/(\d+)\. <([abc]+)>/gu)].map((row) => [row[1]!, row[2]!] as const);
        const meanings = new Map(rows);
        for (const [number, value] of rows) expect(meanings.get(number)).toBe(value);
        const [number, value] = rows[pick % rows.length]!;
        expected = value;
        return `${number}${ENTER}`;
      };
      const tty = person([...searches.map((query) => `${query}${ENTER}`), choose]);
      const picked = await tty.prompts.searchSelect("Модель", {
        all: options, recommended: options.slice(0, 3), recommendedTitle: "Советуем",
      });
      expect(picked).toBe(expected);
    }), { numRuns: 60 });
  });
});

describe("terminal prompts: interruption", () => {
  it.each([["Ctrl+C", CTRL_C], ["Ctrl+C after typing", `abc${CTRL_C}`], ["Ctrl+D", CTRL_D]])(
    "rejects on %s and frees the keyboard",
    async (_name, keys) => {
      const { input, prompts } = person([keys]);
      await expect(prompts.secret("Ключ")).rejects.toMatchObject({ code: "OSINARA_INSTALL_CANCELLED" });
      expect(input.raw).toBe(false);
      expect(input.isPaused()).toBe(true);
    },
  );

  it.each([
    ["ends", (input: PassThrough) => void input.end()],
    ["breaks", (input: PassThrough) => void input.destroy(new Error("read EIO"))],
  ])("rejects when the terminal %s, now and for later questions", async (_name, lose) => {
    const { input, prompts } = person([]);
    const answer = prompts.text("Домен");
    setTimeout(() => lose(input), 20);
    await expect(answer).rejects.toMatchObject({ code: "OSINARA_INSTALL_CANCELLED" });
    await expect(prompts.text("Домен")).rejects.toMatchObject({ code: "OSINARA_INSTALL_CANCELLED" });
  });

  it("rejects an open question on close and asks nothing afterwards", async () => {
    const { prompts } = person([]);
    const answer = prompts.text("Домен");
    setTimeout(() => prompts.close(), 20);
    await expect(answer).rejects.toMatchObject({ code: "OSINARA_INSTALL_CANCELLED" });
    await expect(prompts.confirm("Ещё?")).rejects.toMatchObject({ code: "OSINARA_INSTALL_CANCELLED" });
  });

  it("holds the keyboard only while a question is open", async () => {
    const { input, prompts } = person([(): string => `${String(input.raw)}${ENTER}`]);
    await expect(prompts.text("Домен")).resolves.toBe("true");
    expect(input.raw).toBe(false);
    expect(input.isPaused()).toBe(true);
    expect(input.listenerCount("error")).toBe(0);
  });
});

/** util-linux `script` runs a command inside a real pseudo-terminal; Debian ships it as essential. */
const SCRIPT_PATH = "/usr/bin/script";
const MODULE_PATH = new URL("./terminal-prompts.ts", import.meta.url).href;

/** Runs `body` in a real terminal process; `steps` type keys once the given text is on the screen. */
async function runInTerminal(body: string, steps: readonly (readonly [string, string])[]) {
  const child = spawn(SCRIPT_PATH, ["-qec", "exec \"$TEST_NODE\" --import tsx --input-type=module -e \"$TEST_BODY\"", "/dev/null"], {
    env: {
      ...process.env,
      TEST_BODY: `import { createTerminalPrompts } from ${JSON.stringify(MODULE_PATH)};\n`
        + `const prompts = createTerminalPrompts();\n${body}`,
      TEST_NODE: process.execPath,
    },
    stdio: ["pipe", "pipe", "inherit"],
  });
  const waiting = [...steps];
  let screen = "";
  let consumed = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    screen += chunk.toString();
    const [expected, keys] = waiting[0] ?? [];
    if (expected === undefined || keys === undefined) return;
    const position = screen.indexOf(expected, consumed);
    if (position === -1) return;
    consumed = position + expected.length;
    waiting.shift();
    child.stdin.write(keys);
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 15_000);
  const [code, signal] = await new Promise<[number | null, NodeJS.Signals | null]>((resolve) => {
    child.on("close", (exitCode, exitSignal) => resolve([exitCode, exitSignal]));
  });
  clearTimeout(deadline);
  return { code, screen, timedOut: signal === "SIGKILL" };
}

describe.skipIf(!existsSync(SCRIPT_PATH))("terminal prompts in a real terminal", () => {
  it("lets a failed program end by itself although nobody closed the prompts", async () => {
    const result = await runInTerminal(
      `await prompts.secret("KEY"); process.exitCode = 7;`,
      [["KEY: ", `top-secret${ENTER}`]],
    );
    expect(result).toMatchObject({ code: 7, timedOut: false });
    expect(result.screen).not.toContain("top-secret");
    expect(result.screen).toContain("*".repeat(10));
  }, 20_000);

  it("lets Ctrl+C stop the work between questions", async () => {
    const result = await runInTerminal(
      `await prompts.text("NAME"); setTimeout(() => {}, 60_000); console.log("WORKING");`,
      [["NAME: ", `x${ENTER}`], ["WORKING", CTRL_C]],
    );
    // 128 + SIGINT: the process died of the signal at the first press.
    expect(result).toMatchObject({ code: 130, timedOut: false });
  }, 20_000);

  it("ignores keys typed before the question appeared", async () => {
    const result = await runInTerminal(
      `await prompts.text("NAME"); console.log("WORKING"); await new Promise((done) => setTimeout(done, 500));
       console.log("ANSWER=" + await prompts.confirm("GO?", { defaultAnswer: true }));`,
      [["NAME: ", `x${ENTER}`], ["WORKING", `${ENTER}${ENTER}y`], ["GO? [", `n${ENTER}`]],
    );
    expect(result.screen).toContain("ANSWER=false");
    expect(result).toMatchObject({ code: 0, timedOut: false });
  }, 20_000);
});
