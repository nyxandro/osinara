/**
 * Installer log tests.
 *
 * Constructs covered:
 * - `createInstallLog`: file mode, appending, UTC time, whole error chains.
 * - Redaction of registered secrets and of shapes that are secret whatever their source.
 * - A log that cannot be written is reported once and never throws.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { InstallerError } from "./errors.js";
import { createInstallLog } from "./install-log.js";

const BOT_TOKEN = "8123456789:AAHk3-fakeFAKEfakeFAKEfakeFAKE_12345";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "osinara-install-log-"));
});
afterEach(() => rmSync(directory, { force: true, recursive: true }));

function entries(path: string): Record<string, unknown>[] {
  return readFileSync(path, "utf8").trimEnd().split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

describe("createInstallLog", () => {
  it("creates the parent and a private file only when there is something to write", () => {
    const path = join(directory, "nested", "install.log");
    const log = createInstallLog({ now: () => new Date("2026-12-24T21:00:00+03:00"), path });
    expect(existsSync(path)).toBe(false);

    log.write("PULL_STARTED", { images: 5 });

    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(entries(path)).toEqual([
      { details: { images: 5 }, event: "PULL_STARTED", time: "2026-12-24T18:00:00.000Z" },
    ]);
  });

  it("appends to the log of an earlier run and closes it to other users", () => {
    const path = join(directory, "install.log");
    createInstallLog({ path }).write("FIRST_RUN");
    chmodSync(path, 0o644);

    createInstallLog({ path }).write("SECOND_RUN");

    expect(entries(path).map(({ event }) => event)).toEqual(["FIRST_RUN", "SECOND_RUN"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("keeps the whole cause chain with stacks, which plain JSON would lose", () => {
    const path = join(directory, "install.log");
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED", port: 443 });
    const error = new InstallerError("OSINARA_TEST_FAILED", "Нет связи", {
      cause: new AggregateError([refused], "fetch failed"),
      hint: "Проверьте сеть",
    });

    createInstallLog({ path }).write("STEP_FAILED", { error });

    expect(entries(path)[0]?.details).toMatchObject({
      error: {
        cause: { errors: [{ code: "ECONNREFUSED", port: 443 }], message: "fetch failed" },
        code: "OSINARA_TEST_FAILED",
        hint: "Проверьте сеть",
        stack: expect.stringContaining("install-log.test.ts"),
      },
    });
  });

  it("survives values JSON cannot express", () => {
    const path = join(directory, "install.log");
    const loop: Record<string, unknown> = { size: 10n };
    loop.self = loop;
    const reportFailure = vi.fn();

    createInstallLog({ path, reportFailure }).write("ODD", { body: Buffer.from("abc"), loop });

    expect(entries(path)[0]?.details).toEqual({
      body: "[3 bytes]",
      loop: { self: "[circular]", size: "10" },
    });
    expect(reportFailure).not.toHaveBeenCalled();
  });

  it.each([
    ["Bot API address", `GET https://api.telegram.org/bot${BOT_TOKEN}/getMe failed`, BOT_TOKEN],
    ["percent-encoded token", `url=/bot${BOT_TOKEN.replace(":", "%3A")}/getMe`, "AAHk3-fakeFAKE"],
    ["environment line", "MODEL_API_KEY='two words' next", "two words"],
    ["bare name", "password=hunter22", "hunter22"],
    ["internal key", "SANDBOX_API_KEY_ENCRYPTION_KEY=c2VjcmV0", "c2VjcmV0"],
    ["bearer header", "authorization: Bearer abc.def-ghi", "abc.def-ghi"],
    ["database address", "postgresql://osinara:pa55@postgres:5432/osinara", "pa55"],
    ["owner link", "https://t.me/osinara_bot?start=Zx9_owner-code", "Zx9_owner-code"],
  ])("hides a secret by its shape: %s", (_name, text, secret) => {
    const path = join(directory, "install.log");
    createInstallLog({ path }).write("DIAGNOSTIC", { nested: [{ text }] });
    expect(readFileSync(path, "utf8")).not.toContain(secret);
  });

  it("hides fields named as secrets and leaves ordinary diagnostics readable", () => {
    const path = join(directory, "install.log");
    createInstallLog({ path }).write("STATE", {
      groqApiKey: "plain-value",
      maxOutputTokens: 8_192,
      message: "OSINARA_BOT_TOKEN_REJECTED: Telegram не принял токен",
    });

    expect(entries(path)[0]?.details).toEqual({
      groqApiKey: "[СКРЫТО]",
      maxOutputTokens: 8_192,
      message: "OSINARA_BOT_TOKEN_REJECTED: Telegram не принял токен",
    });
  });

  it("never lets a registered secret reach the file, wherever it appears", () => {
    const path = join(directory, "install.log");
    const secret = fc.string({ maxLength: 60, minLength: 6, unit: "binary" })
      .filter((value) => value.trim().length >= 6 && !"[СКРЫТО]".includes(value.trim()));
    fc.assert(fc.property(fc.array(secret, { maxLength: 3, minLength: 1 }), fc.string(), (secrets, around) => {
      rmSync(path, { force: true });
      const log = createInstallLog({ path });
      secrets.forEach(log.redact);
      const joined = secrets.map((value) => `${around} ${value.trim()} ${around}`);
      const failure = new Error(joined.join("\n"));
      log.write("PROBE", { [joined[0]!]: 1, failure, list: joined, url: encodeURIComponent(secrets[0]!) });

      const strings: string[] = [];
      JSON.parse(readFileSync(path, "utf8"), (key, value: unknown) => {
        strings.push(key);
        if (typeof value === "string") strings.push(value);
        return value;
      });
      for (const value of secrets) {
        expect(strings.some((text) => text.includes(value.trim()))).toBe(false);
      }
    }), { numRuns: 200 });
  });

  it("does not blot the log out because of a mistyped one-letter answer", () => {
    const path = join(directory, "install.log");
    const log = createInstallLog({ path });
    log.redact("");
    log.redact("e");
    log.write("STEP", { title: "Setup complete" });
    expect(entries(path)[0]?.details).toEqual({ title: "Setup complete" });
  });

  it("refuses to follow a link and says so once", () => {
    const target = join(directory, "victim");
    writeFileSync(target, "untouched");
    const path = join(directory, "install.log");
    symlinkSync(target, path);
    const reportFailure = vi.fn();
    const log = createInstallLog({ path, reportFailure });

    log.write("FIRST");
    log.write("SECOND");

    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(reportFailure).toHaveBeenCalledTimes(1);
    expect(reportFailure).toHaveBeenCalledWith(expect.stringContaining("OSINARA_INSTALL_LOG_UNAVAILABLE"));
  });

  it("does not interrupt the installation when the log has nowhere to go", () => {
    const file = join(directory, "file");
    writeFileSync(file, "");
    const reportFailure = vi.fn();

    expect(() => createInstallLog({ path: join(file, "install.log"), reportFailure }).write("EVENT")).not.toThrow();
    expect(reportFailure).toHaveBeenCalledTimes(1);
  });
});
