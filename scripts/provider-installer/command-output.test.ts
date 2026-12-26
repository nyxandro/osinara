/**
 * Readable command result tests.
 *
 * Constructs covered:
 * - `formatCommandResult`: what a person learns from each result; tolerance to unfamiliar shapes.
 * - `isSuccessfulResult`: unhealthy findings are not a success.
 */
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { CLI_COMMANDS } from "./cli.js";
import { formatCommandResult, isSuccessfulResult } from "./command-output.js";

const NOW = new Date("2026-12-24T12:00:00Z");
const METADATA = {
  address: "https://bot.example.com",
  model: "deepseek-v4-pro",
  provider: "deepseek",
  tlsMode: "managed",
  version: "0.91.0",
};

describe("formatCommandResult", () => {
  it.each(["status", "restart"] as const)("tells the version, address, model and provider after %s", (command) => {
    const printed = formatCommandResult(command, { code: "X", healthy: true, ...METADATA }, NOW);
    for (const expected of ["0.91.0", "https://bot.example.com", "deepseek-v4-pro", "DeepSeek"]) {
      expect(printed).toContain(expected);
    }
  });

  it("does not report an unhealthy installation as working", () => {
    const healthy = formatCommandResult("status", { healthy: true, ...METADATA }, NOW);
    const broken = formatCommandResult("status", { healthy: false, ...METADATA }, NOW);
    expect(healthy.startsWith("✓")).toBe(true);
    expect(broken.startsWith("✗")).toBe(true);
    expect(broken).toContain("osinara doctor");
  });

  it("shows every check, and the hint only where something is wrong", () => {
    const printed = formatCommandResult("doctor", {
      checks: [
        { detail: "29.1", hint: "не нужен", ok: true, title: "Docker" },
        { detail: "адрес не отвечает", hint: "Откройте порт 443", ok: false, title: "HTTPS" },
      ],
      code: "OSINARA_DOCTOR_PROBLEMS",
      ...METADATA,
    }, NOW);

    expect(printed).toMatch(/✓ Docker.*29\.1/u);
    expect(printed).toMatch(/✗ HTTPS.*адрес не отвечает/u);
    expect(printed).toContain("Откройте порт 443");
    expect(printed).not.toContain("не нужен");
    expect(printed).toMatch(/1 из 2/u);
  });

  it("prints logs as plain text without letting them control the terminal", () => {
    const printed = formatCommandResult("logs", {
      application: "первая\n\u001b[31mвторая\u001b[0m\u001b]0;title\u0007\n",
      code: "OSINARA_LOGS_READY",
      tls: null,
    }, NOW);
    expect(printed).toContain("первая\nвторая");
    expect(printed).not.toMatch(/\u001b|title/u);
    // The operator's own proxy has no section, instead of an empty one.
    expect(printed).not.toContain("Traefik");
    expect(formatCommandResult("logs", { application: "a", tls: "b" }, NOW)).toContain("Traefik");
  });

  it.each([
    ["2026-12-24T12:14:50Z", /15 минут\b|15 минут[^а-я]/u],
    ["2026-12-24T12:01:00Z", /1 минуту/u],
    ["2026-12-24T12:03:00Z", /3 минуты/u],
    ["2026-12-24T11:59:00Z", /истекает/u],
  ])("puts the owner link on its own line and tells how long it lives: %s", (expiresAt, validity) => {
    const url = "https://t.me/osinara_bot?start=abc";
    const printed = formatCommandResult("owner-bootstrap", { code: "X", expiresAt, url }, NOW);
    expect(printed.split("\n")).toContain(url);
    expect(printed).toMatch(validity);
  });

  it("tells which model was applied", () => {
    const printed = formatCommandResult("config", { primaryModelId: "qwen3.8", provider: "neuraldeep" }, NOW);
    expect(printed).toContain("qwen3.8");
    expect(printed).toContain("NeuralDeep");
  });

  it("neither fails nor prints broken text for any result a future version may return", () => {
    const key = fc.constantFrom(
      "address", "application", "checks", "expiresAt", "healthy", "model", "provider", "tls", "tlsMode", "url", "version",
    );
    const odd = fc.oneof(
      fc.anything(),
      fc.dictionary(key, fc.oneof(fc.anything(), fc.constantFrom("constructor", "__proto__", "managed"))),
      fc.record({ checks: fc.array(fc.anything()) }),
    );
    fc.assert(fc.property(fc.constantFrom(...CLI_COMMANDS), odd, (command, result) => {
      const printed = formatCommandResult(command, result, NOW);
      expect(typeof printed).toBe("string");
      expect(printed).not.toMatch(/\[object |function |NaN/u);
      expect(typeof isSuccessfulResult(command, result)).toBe("boolean");
    }), { numRuns: 500 });
  });
});

describe("isSuccessfulResult", () => {
  it.each([
    ["doctor", { checks: [{ ok: true }] }, true],
    ["doctor", { checks: [{ ok: true }, { ok: false }] }, false],
    // No checks means nothing was proven.
    ["doctor", { checks: [] }, false],
    ["status", { healthy: false }, false],
    ["status", { healthy: true }, true],
    ["owner-bootstrap", {}, false],
    ["install", undefined, true],
  ] as const)("%s %j → %s", (command, result, expected) => {
    expect(isSuccessfulResult(command, result)).toBe(expected);
  });
});
