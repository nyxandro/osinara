/**
 * What apt means when it fails, in words a person can act on.
 *
 * Exports:
 * - `classifyAptFailure`: the kind of failure and the names worth showing (host, waiting program).
 * - `AptError`: the same for a person, with a next step; `kind` lets the caller try another source.
 *
 * apt runs with LC_ALL=C. The phrases were seen in runs of apt 3.2.1 against locked folders, dead hosts,
 * foreign keys and conflicting packages, and looked up in 2.4.5, 2.6.1 and 3.0.3 of supported systems.
 */
import { InstallerError } from "../errors.js";
import type { HostCommandError } from "../process-runner.js";
import { technicalCause } from "./command-failure.js";

export type AptFailureKind =
  | "clock"
  | "conflict"
  | "interrupted"
  | "locked"
  | "no-space"
  | "not-found"
  | "signature"
  | "sources"
  | "timed-out"
  | "unknown"
  | "unreachable";

export interface AptFailure {
  /** Host of the repository apt complains about. */
  readonly host: string | null;
  readonly kind: AptFailureKind;
  /** The line of apt that names the failure, in English; empty when apt said nothing. */
  readonly line: string;
  /** Program that holds apt's lock, when apt names it. */
  readonly lockHolder: string | null;
  /** Package apt cannot find. */
  readonly packageName: string | null;
}

/** Order matters: the cause is looked for before the general complaint that follows it. */
const PATTERNS: readonly (readonly [AptFailureKind, RegExp])[] = [
  ["locked", /Could not get lock|is another process using it|locked by another process/u],
  ["interrupted", /dpkg was interrupted|--fix-broken install|dependency problems prevent configuration/u],
  ["no-space", /No space left on device|don't have enough free space/u],
  ["clock", /is not valid yet|not yet valid/u],
  ["sources", /Conflicting values set for option Signed-By|list of sources could not be read|Malformed (?:entry|line|stanza)/u],
  // A dead host also leaves "Some index files failed" and "no installation candidate" behind it.
  ["unreachable", /Failed to fetch|Could not (?:resolve|connect)|does not have a Release file|Unable to connect|Connection (?:failed|timed out)/u],
  ["signature", /NO_PUBKEY|is not signed|signatures? (?:couldn't be verified|were invalid|verification failed)/u],
  ["conflict", /remove is disabled|held broken packages|unmet dependencies|Unable to (?:correct problems|satisfy dependencies)|--allow-change-held-packages/u],
  ["not-found", /Unable to locate package|no installation candidate/u],
];

function lineAt(text: string, position: number): string {
  const end = text.indexOf("\n", position);
  return text.slice(text.lastIndexOf("\n", position) + 1, end === -1 ? undefined : end).trim();
}

function firstComplaint(stderr: string): string {
  const position = stderr.search(/^E: /mu);
  return position === -1 ? "" : lineAt(stderr, position);
}

export function classifyAptFailure({ stderr, timedOut }: HostCommandError): AptFailure {
  const found: readonly [AptFailureKind, string] =
    findKind(stderr) ?? [timedOut ? "timed-out" : "unknown", firstComplaint(stderr)];
  const [kind, line] = found;
  return {
    host: hostOf(line),
    kind,
    line,
    lockHolder: /It is held by process \d+ \(([^)\n]+)\)/u.exec(stderr)?.[1] ?? null,
    packageName: /Unable to locate package (\S+)/u.exec(stderr)?.[1]
      ?? /Package '?([^\s']+)'? has no installation candidate/u.exec(stderr)?.[1]
      ?? null,
  };
}

function findKind(stderr: string): readonly [AptFailureKind, string] | null {
  for (const [kind, pattern] of PATTERNS) {
    const position = stderr.search(pattern);
    if (position !== -1) return [kind, lineAt(stderr, position)];
  }
  return null;
}

function hostOf(line: string): string | null {
  return /https?:\/\/([a-z0-9.-]+)/iu.exec(line)?.[1] ?? null;
}

interface Explanation {
  readonly code: string;
  readonly hint: string;
  readonly message: string;
}

function explain(failure: AptFailure, conflicting: readonly string[]): Explanation {
  const from = failure.host === null ? "" : ` с адреса ${failure.host}`;
  switch (failure.kind) {
    case "clock":
      return {
        code: "OSINARA_HOST_CLOCK_WRONG",
        hint: "Включите автоматическую настройку времени командой timedatectl set-ntp true, подождите минуту и повторите установку",
        message: "На сервере неверное время: система считает свежие списки программ выпущенными в будущем",
      };
    case "conflict":
      return {
        code: "OSINARA_APT_PACKAGE_CONFLICT",
        hint: conflicting.length > 0
          ? `Если эти программы вам не нужны, удалите их командой apt-get remove ${conflicting.join(" ")} и повторите установку. Контейнеры, которые в них работают, остановятся`
          : "Проверьте, не стоят ли на сервере пакеты docker.io, containerd, runc или podman-docker: они мешают официальному Docker. Удалите ненужные командой apt-get remove и повторите установку",
        message: conflicting.length > 0
          ? `Нужные программы не ставятся рядом с уже установленными: ${conflicting.join(", ")}. Удалять их без вас установка не будет`
          : "Нужные программы не ставятся рядом с теми, что уже есть на сервере. Удалять чужое без вас установка не будет",
      };
    case "interrupted":
      return {
        code: "OSINARA_APT_INTERRUPTED",
        hint: "Доведите её до конца под root: dpkg --configure -a && apt-get --fix-broken install. Затем повторите установку Osinara",
        message: "На сервере оборвалась прошлая установка каких-то программ, и до её завершения новые не ставятся",
      };
    case "locked":
      return {
        code: "OSINARA_APT_LOCKED",
        hint: "Подождите, пока он закончит: на новом сервере обновления идут до получаса. Затем повторите установку. Перезагружать сервер в это время не надо",
        message: `Не дождались очереди на установку программ: её занимает другой процесс${failure.lockHolder === null ? "" : ` (${failure.lockHolder})`}`,
      };
    case "no-space":
      return {
        code: "OSINARA_APT_NO_SPACE",
        hint: "Освободите место на диске (сколько осталось, покажет df -h) и повторите установку",
        message: "На диске сервера закончилось место, программы не установились",
      };
    case "not-found":
      return {
        code: "OSINARA_APT_PACKAGE_NOT_FOUND",
        hint: "Обычно это значит, что список программ скачался не полностью. Выполните apt-get update, посмотрите на ошибки в конце и повторите установку",
        message: `Система не знает программу${failure.packageName === null ? ", которую нужно поставить" : ` ${failure.packageName}`}`,
      };
    case "signature":
      return {
        code: "OSINARA_APT_SIGNATURE_INVALID",
        hint: "Повторите установку позже. Если ошибка останется, проверьте файлы в папке /etc/apt/sources.list.d: адреса, которые вам не нужны, оттуда можно убрать",
        message: `Подпись программ${from} не прошла проверку, поэтому они не установлены`,
      };
    case "sources":
      return {
        code: "OSINARA_APT_SOURCES_INVALID",
        hint: "Выполните apt-get update: она назовёт файл с ошибкой. Исправьте или уберите его и повторите установку",
        message: "В списке адресов, откуда система берёт программы (папка /etc/apt), есть ошибка",
      };
    case "unreachable":
      return {
        code: "OSINARA_APT_SOURCE_UNREACHABLE",
        hint: "Проверьте, что у сервера есть выход в интернет, и повторите установку. Если этот адрес вам не нужен, уберите его из папки /etc/apt/sources.list.d",
        message: `Не удалось скачать программы${from}`,
      };
    case "timed-out":
      return {
        code: "OSINARA_APT_TIMED_OUT",
        hint: "Повторите установку. Если это случится снова, у сервера слишком медленная связь с интернетом или диск: спросите у хостера",
        message: "Установка программ шла слишком долго и остановлена",
      };
    case "unknown":
      return {
        code: "OSINARA_APT_FAILED",
        hint: "Выполните apt-get update, исправьте ошибку, которую она покажет, и повторите установку",
        message: `Система не смогла установить программы${failure.line === "" ? "" : ` и ответила: ${failure.line}`}`,
      };
  }
}

export class AptError extends InstallerError {
  public readonly kind: AptFailureKind;

  public constructor(failure: AptFailure, cause: HostCommandError, conflicting: readonly string[] = []) {
    const { code, hint, message } = explain(failure, conflicting);
    super(code, message, { cause: technicalCause(cause), hint });
    this.name = "AptError";
    this.kind = failure.kind;
  }
}
