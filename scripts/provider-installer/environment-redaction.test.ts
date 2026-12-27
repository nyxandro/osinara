/**
 * Secrets of `/opt/osinara/.env` that must never reach the installation log.
 *
 * Constructs covered:
 * - Every value, quoted or not, is named to the log; harmless bindings stay readable.
 * - Damaged lines are secrets as a whole: Compose quotes exactly those in its errors.
 * - The real log hides a value registered this way wherever Docker repeats it.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { expect, it, onTestFinished } from "vitest";

import { redactEnvironment } from "./environment-redaction.js";
import { createInstallLog } from "./install-log.js";

function redactedOf(environment: Buffer | string): string[] {
  const redacted: string[] = [];
  redactEnvironment({ redact: (secret) => void redacted.push(secret) }, environment);
  return redacted;
}

it("names the bare value of a quoted line", () => {
  expect(redactedOf(Buffer.from("MODEL_API_KEY='sk-1=2'\nPOSTGRES_PASSWORD=plain\nTOKEN=\"double\"\n")))
    .toEqual(expect.arrayContaining(["sk-1=2", "plain", "double"]));
});

it("keeps the public bindings and comments readable", () => {
  const redacted = redactedOf([
    "# Written by the installer",
    "PUBLIC_BASE_URL='https://bot.example.com'",
    "TELEGRAM_BOT_USERNAME='osinara_test_bot'",
    "OSINARA_SERVER_ADDRESSES='46.4.10.20'",
  ].join("\n"));

  expect(redacted.filter((secret) => secret !== "")).toEqual([]);
});

it("treats a line without a name as a secret", () => {
  expect(redactedOf("MODEL_API_KEY='sk-first\nsk-second-half'\n")).toEqual(expect.arrayContaining(["sk-second-half"]));
});

it("finds every value whatever surrounds it", () => {
  const name = fc.stringMatching(/^[A-Z][A-Z_]{3,12}_KEY$/u);
  const value = fc.stringMatching(/^[A-Za-z0-9_:=$\\-]{1,40}$/u);
  const quote = fc.constantFrom("", "'", "\"");
  fc.assert(fc.property(fc.array(fc.tuple(name, value, quote), { minLength: 1 }), (entries) => {
    const redacted = redactedOf(entries.map(([key, secret, mark]) => `${key}=${mark}${secret}${mark}`).join("\n"));
    for (const [, secret] of entries) expect(redacted).toContain(secret);
  }));
});

it("hides a value in the error of a command that quotes the broken line", () => {
  const directory = mkdtempSync(join(tmpdir(), "osinara-redaction-"));
  onTestFinished(() => rmSync(directory, { force: true, recursive: true }));
  const path = join(directory, "install.log");
  const log = createInstallLog({ path });

  redactEnvironment(log, "DATABASE_URL='postgresql://x'\nbroken-secret-value-1\nPUBLIC_BASE_URL='https://bot.example.com'\n");
  log.write("COMMAND_FAILED", { stderr: "line 2: unexpected character in \"broken-secret-value-1\" near https://bot.example.com" });

  const text = readFileSync(path, "utf8");
  expect(text).not.toContain("broken-secret-value-1");
  expect(text).toContain("https://bot.example.com");
});
