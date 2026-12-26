/**
 * The installed server's own files: its address and the credentials of its bot.
 *
 * Exports:
 * - `requireManagedFile`: a root-owned file with exact permissions, or what is wrong with it and the
 *   command that repairs it.
 * - `readInstalledAddress`: the address Osinara is published at, with our certificate for a bare IP.
 * - `readInstalledEnvironment`: named values of `/opt/osinara/.env`.
 * - `UPDATE_JOURNAL_HINT`: where to look when files of a release are missing or damaged.
 */
import { lstat, readFile, realpath } from "node:fs/promises";

import { InstallerError } from "../errors.js";
import { OWN_CERTIFICATE_PATH, parseTlsEnvironment, usesOwnCertificate } from "../host-contracts.js";
import { ENV_PATH, TLS_ENV_PATH } from "../host-layout.js";
import { unlessAbsent } from "../state/durable-files.js";
import type { InstalledAddress } from "./installed-address.js";

const INVALID_FILE_CODE = "OSINARA_OPERATION_FILE_INVALID";
export const UPDATE_JOURNAL_HINT =
  "Посмотрите, чем закончилось последнее обновление: journalctl -u osinara-deploy.service";

/** The file's bytes, when it is a real file of root with exactly these permissions. */
export async function requireManagedFile(path: string, mode: number): Promise<Buffer> {
  const refuse = (code: string, message: string, hint: string): never => {
    throw new InstallerError(code, message, { hint });
  };
  const metadata = await unlessAbsent(() => lstat(path));
  if (metadata === null) {
    return refuse(
      "OSINARA_OPERATION_FILE_MISSING",
      `На сервере нет файла ${path}, без него Osinara не может работать`,
      `Верните файл на место, если его удалили. ${UPDATE_JOURNAL_HINT}`,
    );
  }
  if (!metadata.isFile() || metadata.isSymbolicLink() || await realpath(path) !== path) {
    refuse(INVALID_FILE_CODE, `На месте файла ${path} лежит ссылка или папка`, "Верните на это место настоящий файл");
  }
  if (metadata.uid !== 0 || metadata.gid !== 0 || (metadata.mode & 0o777) !== mode) {
    refuse(
      INVALID_FILE_CODE,
      `У файла ${path} неправильный владелец или права доступа`,
      `Верните их командой: chown root:root ${path} && chmod ${mode.toString(8)} ${path}`,
    );
  }
  return await readFile(path);
}

export async function readInstalledAddress(): Promise<InstalledAddress> {
  const tls = parseTlsEnvironment(await requireManagedFile(TLS_ENV_PATH, 0o600));
  if (!usesOwnCertificate(tls.hostname)) return tls;
  return { ...tls, ownCertificatePem: (await requireManagedFile(OWN_CERTIFICATE_PATH, 0o644)).toString("utf8") };
}

/** The installer writes values in single quotes; a person who edited the file may have left them out. */
export async function readInstalledEnvironment<Name extends string>(names: readonly Name[]): Promise<Record<Name, string>> {
  const text = (await requireManagedFile(ENV_PATH, 0o600)).toString("utf8");
  return Object.fromEntries(names.map((name) => {
    const value = new RegExp(`^${name}=(['"]?)([^'"\\r\\n]+)\\1$`, "mu").exec(text)?.[2];
    if (value === undefined) {
      throw new InstallerError(
        "OSINARA_OPERATION_ENVIRONMENT_INVALID",
        `В файле ${ENV_PATH} нет обязательной строки ${name}`,
        { hint: "Верните строку из копии файла: установка записывает её один раз" },
      );
    }
    return [name, value];
  })) as Record<Name, string>;
}
