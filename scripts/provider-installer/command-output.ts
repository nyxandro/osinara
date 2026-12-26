/**
 * Results of `osinara` commands as a person reads them.
 *
 * Exports:
 * - `formatCommandResult`: Russian text of one result; an empty string when there is nothing to say.
 * - `isSuccessfulResult`: false when a command worked but found the installation unhealthy.
 *
 * Key constructs:
 * - Results come from modules with their own release pace, so every field is read defensively: known
 *   ones are shown, unknown ones stay available through `--json`.
 */
import { isIP } from "node:net";

import { PROVIDER_NAMES } from "../../agent/lib/provider-catalog/provider-failure.js";
import type { CliCommand } from "./cli.js";
import { printableText } from "./terminal-output.js";

const MINUTE_MS = 60_000;
const TLS_MODE_LABELS: ReadonlyMap<string, string> = new Map([
  ["external", "через ваш обратный прокси"],
  ["managed", "сертификат получает и продлевает сама Osinara"],
]);

const PROVIDER_LABELS: ReadonlyMap<string, string> = new Map(Object.entries(PROVIDER_NAMES));

type Fields = Readonly<Record<string, unknown>>;

function asFields(value: unknown): Fields {
  return typeof value === "object" && value !== null ? value as Fields : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? printableText(value).trim() : undefined;
}

function minutesWord(count: number): string {
  const lastTwo = count % 100;
  const last = count % 10;
  if (lastTwo >= 11 && lastTwo <= 14) return "минут";
  if (last === 1) return "минуту";
  return last >= 2 && last <= 4 ? "минуты" : "минут";
}

function labelled(rows: readonly (readonly [string, string | undefined])[]): string[] {
  return rows.flatMap(([label, value]) => value === undefined ? [] : [`  ${label}: ${value}`]);
}

function modelRows(result: Fields): string[] {
  const provider = text(result.provider);
  return labelled([
    ["Модель", text(result.model) ?? text(result.primaryModelId)],
    ["Поставщик модели", PROVIDER_LABELS.get(provider ?? "") ?? provider],
  ]);
}

/** A bare IP has no certificate of a public authority; Telegram was given the server's own one. */
function describeTls(tlsMode: string | undefined, address: string | undefined): string | undefined {
  if (tlsMode === "managed" && isIP(URL.parse(address ?? "")?.hostname ?? "") !== 0) {
    return "собственный сертификат сервера, у Telegram есть его копия";
  }
  return tlsMode === undefined ? undefined : TLS_MODE_LABELS.get(tlsMode) ?? tlsMode;
}

function installationRows(result: Fields): string[] {
  const tlsMode = text(result.tlsMode);
  return [
    ...labelled([["Версия", text(result.version)], ["Адрес", text(result.address)]]),
    ...modelRows(result),
    ...labelled([["HTTPS", describeTls(tlsMode, text(result.address))]]),
  ];
}

function doctorChecks(result: Fields): Fields[] {
  return Array.isArray(result.checks) ? result.checks.map(asFields) : [];
}

function formatStatus(result: Fields): string {
  const headline = result.healthy === false
    ? "✗ Osinara не отвечает. Что именно не так, покажет команда: osinara doctor"
    : "✓ Osinara работает";
  return [headline, ...installationRows(result)].join("\n");
}

function formatDoctor(result: Fields): string {
  const checks = doctorChecks(result);
  const failed = checks.filter((check) => check.ok !== true).length;
  const rows = checks.flatMap((check) => {
    const detail = text(check.detail);
    const hint = check.ok === true ? undefined : text(check.hint);
    return [
      `${check.ok === true ? "✓" : "✗"} ${text(check.title) ?? "Проверка без названия"}${detail === undefined ? "" : `: ${detail}`}`,
      ...(hint === undefined ? [] : [`  Что сделать: ${hint}`]),
    ];
  });
  if (checks.length === 0) return "✗ Программа не выполнила ни одной проверки";
  const verdict = failed === 0
    ? "✓ Всё в порядке"
    : `✗ Не пройдено проверок: ${failed} из ${checks.length}`;
  return [...rows, "", verdict, ...installationRows(result)].join("\n");
}

function formatLogs(result: Fields): string {
  const section = (title: string, content: unknown): string[] =>
    typeof content === "string"
      ? [`=== ${title} ===`, printableText(content).trimEnd() || "Записей нет", ""]
      : [];
  return [
    ...section("Журнал Osinara", result.application),
    ...section("Журнал Traefik, который отвечает за HTTPS", result.tls),
  ].join("\n").trimEnd();
}

function formatOwnerBootstrap(result: Fields, now: Date): string {
  const url = text(result.url);
  if (url === undefined) return "✗ Ссылка владельца не получена. Выполните команду ещё раз";
  const remainingMs = Date.parse(text(result.expiresAt) ?? "") - now.getTime();
  const minutes = Math.round(remainingMs / MINUTE_MS);
  const validity = Number.isNaN(minutes)
    ? []
    : [minutes < 1
        ? "Срок ссылки уже истекает. Если она не сработает, выполните команду ещё раз."
        : `Ссылка действует ${minutes} ${minutesWord(minutes)}. Потом понадобится новая: выполните команду ещё раз.`];
  return [
    "Откройте эту ссылку и нажмите «Запустить» в Telegram:",
    "",
    url,
    "",
    ...validity,
    "Владельцем станет тот, кто откроет её первым, поэтому никому её не пересылайте.",
  ].join("\n");
}

export function formatCommandResult(command: CliCommand, value: unknown, now: Date): string {
  // `install` talks to the person while it works and has nothing left to add.
  if (command === "install" || value === undefined) return "";
  const result = asFields(value);
  switch (command) {
    case "config":
      return ["✓ Новые настройки модели применены", ...modelRows(result)].join("\n");
    case "doctor":
      return formatDoctor(result);
    case "logs":
      return formatLogs(result);
    case "owner-bootstrap":
      return formatOwnerBootstrap(result, now);
    case "restart":
      return ["✓ Osinara перезапущена и отвечает", ...installationRows(result)].join("\n");
    case "status":
      return formatStatus(result);
  }
}

export function isSuccessfulResult(command: CliCommand, value: unknown): boolean {
  const result = asFields(value);
  switch (command) {
    case "doctor": {
      const checks = doctorChecks(result);
      return checks.length > 0 && checks.every((check) => check.ok === true);
    }
    case "owner-bootstrap":
      return text(result.url) !== undefined;
    case "status":
      return result.healthy !== false;
    default:
      return true;
  }
}
