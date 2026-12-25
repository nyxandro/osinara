/**
 * How far an installation got: `/opt/osinara/.install/state.json`.
 *
 * Exports:
 * - `InstallationState`: the record; no secrets, and nothing that can be checked on the server instead.
 * - `readInstallationState`: null when there is none; a damaged or newer record stops the program.
 * - `writeInstallationState` / `updateInstallationState`: durable replacement, forward only.
 * - `serializeInstallationState`: the bytes the staged tree carries from its first moment.
 * - `damagedRecord`: one of the installer's own records cannot be believed.
 *
 * Key constructs:
 * - `requireForwardChange`: deleting an unfinished installation is allowed by proofs that rest on this
 *   record, so a phase, the start time and the fact of a webhook attempt never go back.
 */
import { dirname } from "node:path";

import { z } from "zod";

import type { AddressKind, TlsMode } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { INSTALL_STATE_PATH } from "../host-layout.js";
import {
  ensureDirectory,
  explainFailure,
  pathOn,
  replaceFile,
  unlessAbsent,
  type InstallationHost,
} from "./durable-files.js";

const SCHEMA_VERSION = 1;
export const STATE_DIRECTORY_MODE = 0o700;
export const STATE_FILE_MODE = 0o600;
const OTHERS_ACCESS_MASK = 0o077;
const VERSION_PATTERN = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u;
const HOSTNAME_PATTERN = /^[a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?$/u;
const ERROR_CODE_PATTERN = /^[A-Z][A-Z0-9_]*$/u;

/** `staged`: files only; `data-started`: the database may exist; `done`: never touched again. */
const PHASES = ["staged", "data-started", "done"] as const;
export type InstallationPhase = (typeof PHASES)[number];

export interface InstallationState {
  readonly addressKind: AddressKind;
  readonly cliVersion: string;
  /** Host part of the public address: a name, or a bare IP for `addressKind: "ip"`. */
  readonly hostname: string;
  readonly installId: string;
  readonly lastError: { readonly at: string; readonly code: string; readonly step: string } | null;
  readonly phase: InstallationPhase;
  readonly releaseVersion: string;
  readonly schemaVersion: typeof SCHEMA_VERSION;
  readonly startedAt: string;
  readonly tlsMode: TlsMode;
  /** Written before the first `setWebhook`: without it nobody could have become the owner. */
  readonly webhookAttemptedAt: string | null;
}

const timestampSchema = z.iso.datetime({ offset: false });
const versionSchema = z.string().regex(VERSION_PATTERN);
const stateSchema: z.ZodType<InstallationState> = z.object({
  addressKind: z.enum(["domain", "ip", "sslip"]),
  cliVersion: versionSchema,
  hostname: z.string().regex(HOSTNAME_PATTERN),
  installId: z.uuid(),
  lastError: z.object({
    at: timestampSchema,
    code: z.string().regex(ERROR_CODE_PATTERN),
    step: z.string().min(1),
  }).strict().nullable(),
  phase: z.enum(PHASES),
  releaseVersion: versionSchema,
  schemaVersion: z.literal(SCHEMA_VERSION),
  startedAt: timestampSchema,
  tlsMode: z.enum(["external", "managed"]),
  webhookAttemptedAt: timestampSchema.nullable(),
}).strict();
const schemaVersionSchema = z.object({ schemaVersion: z.int().positive() });

export function damagedRecord(path: string, cause: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_INSTALL_STATE_INVALID",
    `Запись о ходе установки ${path} повреждена или изменена вручную, поэтому программа не знает, на чём остановилась установка`,
    {
      cause,
      hint: "Ничего на сервере не изменено. Если вы правили этот файл, верните его прежнее содержимое и повторите ту же команду",
    },
  );
}

function parseState(path: string, text: string): InstallationState {
  let decoded: unknown;
  try {
    decoded = JSON.parse(text);
  } catch (error) {
    throw damagedRecord(path, error);
  }
  const version = schemaVersionSchema.safeParse(decoded);
  if (version.success && version.data.schemaVersion > SCHEMA_VERSION) {
    throw new InstallerError(
      "OSINARA_INSTALL_STATE_NEWER",
      "Эту установку начала более новая версия программы, текущая не умеет её продолжить",
      { hint: "Запустите установку командой со страницы Osinara: она скачает последнюю версию программы" },
    );
  }
  const state = stateSchema.safeParse(decoded);
  if (!state.success) throw damagedRecord(path, state.error);
  return state.data;
}

export async function readInstallationState(host: InstallationHost): Promise<InstallationState | null> {
  const path = pathOn(host, INSTALL_STATE_PATH);
  const metadata = await unlessAbsent(() => host.fs.lstat(path));
  if (metadata === null) return null;
  // The record permits deletion, so a file another account could have written is not believed.
  if (
    !metadata.isFile()
    || metadata.uid !== host.owner.uid
    || metadata.gid !== host.owner.gid
    || (metadata.mode & OTHERS_ACCESS_MASK) !== 0
  ) {
    throw damagedRecord(path, new Error("the state file has a foreign owner, type or permissions"));
  }
  return parseState(path, await host.fs.readFile(path, "utf8"));
}

export function serializeInstallationState(state: InstallationState): Buffer {
  return Buffer.from(`${JSON.stringify(stateSchema.parse(state), null, 2)}\n`, "utf8");
}

function requireForwardChange(previous: InstallationState, next: InstallationState): void {
  const lost = [
    previous.installId === next.installId ? null : "installId",
    previous.startedAt === next.startedAt ? null : "startedAt",
    PHASES.indexOf(next.phase) >= PHASES.indexOf(previous.phase) ? null : "phase",
    previous.webhookAttemptedAt === null || next.webhookAttemptedAt !== null ? null : "webhookAttemptedAt",
  ].filter((field) => field !== null);
  if (lost.length === 0) return;
  throw new InstallerError(
    "OSINARA_INSTALL_STATE_REGRESSION",
    "Программа попыталась записать, что установка вернулась на уже пройденный этап. Это ошибка самой программы, запись не изменена",
    {
      cause: new Error(`the installation state must not go back: ${lost.join(", ")}`),
      hint: "Повторите ту же команду: установка продолжится с последнего записанного этапа",
    },
  );
}

export async function writeInstallationState(
  host: InstallationHost,
  state: InstallationState,
): Promise<void> {
  const previous = await readInstallationState(host);
  if (previous !== null) requireForwardChange(previous, state);
  const path = pathOn(host, INSTALL_STATE_PATH);
  try {
    await ensureDirectory(host, dirname(path), STATE_DIRECTORY_MODE);
    await replaceFile(host, path, serializeInstallationState(state), STATE_FILE_MODE);
  } catch (error) {
    throw explainFailure("OSINARA_INSTALL_STATE_WRITE_FAILED", "Не удалось записать, на чём остановилась установка", error);
  }
}

export type InstallationStateChange = Partial<
  Omit<InstallationState, "installId" | "schemaVersion" | "startedAt">
>;

export async function updateInstallationState(
  host: InstallationHost,
  change: InstallationStateChange,
): Promise<InstallationState> {
  const previous = await readInstallationState(host);
  if (previous === null) {
    throw damagedRecord(pathOn(host, INSTALL_STATE_PATH), new Error("the state file has disappeared"));
  }
  const next: InstallationState = { ...previous, ...change };
  await writeInstallationState(host, next);
  return next;
}
