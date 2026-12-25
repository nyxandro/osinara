/**
 * The server's own certificate for an address without a domain.
 *
 * Exports:
 * - `createSelfSignedCertificate`: makes the pair with openssl, or keeps a valid one of the same address.
 *
 * Key constructs:
 * - The address stands both as the name and in the list of addresses: Telegram checks an uploaded
 *   certificate by name, everyone else by the list.
 * - An existing pair is kept as long as it fits: Telegram holds a copy of the certificate, and a new one
 *   would silently cut the bot off until the next registration.
 */
import { createPrivateKey, X509Certificate } from "node:crypto";
import { chmod, readFile, rename, rm } from "node:fs/promises";
import { isIP } from "node:net";

import type { HostCommandRunner } from "../contracts.js";
import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError } from "../errors.js";
import { TEMPORARY_SUFFIX, unlessAbsent } from "../state/durable-files.js";

const VALIDITY_DAYS = 3_650;
/** Nothing renews the pair by itself, so one that ends within a year is replaced while a person is here. */
const MINIMUM_REMAINING_MS = 365 * 24 * 60 * 60 * 1_000;
const OPENSSL_TIMEOUT_MS = 60_000;
const CERTIFICATE_MODE = 0o644;
const KEY_MODE = 0o600;

export interface SelfSignedCertificateInput {
  readonly certificatePath: string;
  readonly ip: string;
  readonly keyPath: string;
  readonly now?: () => Date;
  readonly run: HostCommandRunner;
}

export interface SelfSignedCertificate {
  readonly certificatePem: string;
  readonly created: boolean;
}

/** Why the files are not a lasting pair for this address, in words for the log; null when they are one. */
function describeMisfit(certificatePem: string, keyPem: string, ip: string, now: Date): string | null {
  try {
    const certificate = new X509Certificate(certificatePem);
    if (certificate.subject !== `CN=${ip}` || certificate.checkIP(ip) === undefined) return "another address";
    if (!certificate.checkPrivateKey(createPrivateKey(keyPem))) return "the key belongs to another certificate";
    return Date.parse(certificate.validTo) - now.getTime() < MINIMUM_REMAINING_MS ? "about to expire" : null;
  } catch (error) {
    return `unreadable: ${error instanceof Error ? error.message : String(error)}`;
  }
}

export async function createSelfSignedCertificate({
  certificatePath,
  ip,
  keyPath,
  now = () => new Date(),
  run,
}: SelfSignedCertificateInput): Promise<SelfSignedCertificate> {
  if (isIP(ip) !== 4) throw new Error(`a certificate without a domain needs an IPv4 address, got ${ip}`);

  const [existingCertificate, existingKey] = await Promise.all(
    [certificatePath, keyPath].map((path) => unlessAbsent(() => readFile(path, "utf8"))),
  ) as [string | null, string | null];
  if (
    existingCertificate !== null
    && existingKey !== null
    && describeMisfit(existingCertificate, existingKey, ip, now()) === null
  ) {
    await chmod(keyPath, KEY_MODE);
    return { certificatePem: existingCertificate, created: false };
  }

  const draftCertificate = `${certificatePath}${TEMPORARY_SUFFIX}`;
  const draftKey = `${keyPath}${TEMPORARY_SUFFIX}`;
  try {
    await run({
      args: [
        "req", "-newkey", "rsa:2048", "-sha256", "-nodes", "-keyout", draftKey,
        "-x509", "-days", String(VALIDITY_DAYS), "-out", draftCertificate,
        "-subj", `/CN=${ip}`, "-addext", `subjectAltName=IP:${ip}`,
      ],
      command: "openssl",
      timeoutMs: OPENSSL_TIMEOUT_MS,
    });
    await Promise.all([chmod(draftKey, KEY_MODE), chmod(draftCertificate, CERTIFICATE_MODE)]);
    const certificatePem = await readFile(draftCertificate, "utf8");
    const misfit = describeMisfit(certificatePem, await readFile(draftKey, "utf8"), ip, now());
    if (misfit !== null) throw new Error(`openssl made an unusable certificate: ${misfit}`);
    // A stop between the two renames leaves a pair that does not match, and the next run makes it anew.
    await rename(draftKey, keyPath);
    await rename(draftCertificate, certificatePath);
    return { certificatePem, created: true };
  } catch (error) {
    await Promise.all([draftKey, draftCertificate].map((path) => rm(path, { force: true })));
    throw new InstallerError(
      "OSINARA_INSTALL_CERTIFICATE_FAILED",
      "Не удалось создать собственный сертификат сервера, без него Telegram не сможет отправлять сообщения боту",
      {
        cause: technicalCause(error),
        hint: "Проверьте, что на диске есть место и установлена программа openssl (apt-get install -y openssl), и повторите установку",
      },
    );
  }
}
