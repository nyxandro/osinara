/**
 * Installer error contract tests.
 *
 * Constructs covered:
 * - `InstallerError`: code, explanation and hint survive separately.
 * - `describeError`: the innermost known cause leads; foreign text never reaches a person.
 */
import { describe, expect, it } from "vitest";

import { describeError, InstallerError, isInstallerError } from "./errors.js";

describe("InstallerError", () => {
  it("keeps the code, the explanation and the hint apart", () => {
    const error = new InstallerError("OSINARA_TEST", "Порт занят: 443", { hint: "Освободите порт" });

    expect(error).toMatchObject({
      code: "OSINARA_TEST",
      explanation: "Порт занят: 443",
      hint: "Освободите порт",
      message: "OSINARA_TEST: Порт занят: 443",
    });
    expect(isInstallerError(error)).toBe(true);
    expect(isInstallerError(new Error("OSINARA_TEST: Порт занят"))).toBe(false);
  });
});

describe("describeError", () => {
  it("leads with the code and hint of the deepest known cause and keeps every explanation", () => {
    const busy = new InstallerError("OSINARA_PORT_BUSY", "Порт 443 занят программой nginx", {
      hint: "Остановите nginx",
    });
    const error = new InstallerError("OSINARA_PREPARE_FAILED", "Сервер не готов", {
      cause: busy,
      hint: "Повторите установку",
    });

    expect(describeError(error)).toEqual({
      code: "OSINARA_PORT_BUSY",
      explanations: ["Сервер не готов", "Порт 443 занят программой nginx"],
      hint: "Остановите nginx",
    });
  });

  it("finds a known cause behind a foreign wrapper and falls back to an outer hint", () => {
    const inner = new InstallerError("OSINARA_INNER", "Нет места на диске");
    const wrapper = new Error("wrapped in english", { cause: inner });
    const error = new InstallerError("OSINARA_OUTER", "Скачивание остановилось", {
      cause: wrapper,
      hint: "Освободите место",
    });

    expect(describeError(error)).toEqual({
      code: "OSINARA_INNER",
      explanations: ["Скачивание остановилось", "Нет места на диске"],
      hint: "Освободите место",
    });
  });

  it("does not repeat an explanation that was passed through unchanged", () => {
    const inner = new InstallerError("OSINARA_INNER", "Нет связи");
    const error = new InstallerError("OSINARA_OUTER", "Нет связи", { cause: inner });
    expect(describeError(error).explanations).toEqual(["Нет связи"]);
  });

  it.each([
    ["a foreign error", new Error("ENOENT: no such file, open '/opt/osinara/.env'")],
    ["not an error at all", "string thrown"],
    ["nothing", undefined],
  ])("hides technical text of %s behind the stable code", (_name, error) => {
    const description = describeError(error);
    expect(description.code).toBe("OSINARA_CLI_OPERATION_FAILED");
    expect(description.explanations.join(" ")).not.toMatch(/ENOENT|thrown/u);
  });

  it("ends on a chain that refers to itself", () => {
    const first = new InstallerError("OSINARA_FIRST", "Первая");
    const second = new InstallerError("OSINARA_SECOND", "Вторая", { cause: first });
    first.cause = second;
    expect(describeError(second).code).toBe("OSINARA_FIRST");
  });
});
