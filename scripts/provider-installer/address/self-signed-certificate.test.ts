/**
 * Own certificate tests.
 *
 * Constructs covered:
 * - `createSelfSignedCertificate`: a fitting pair is kept, anything else is replaced, a failure leaves
 *   no half-made files and names its cause.
 * - The real openssl command, where openssl is installed.
 */
import { spawnSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkServerIdentity, type PeerCertificate } from "node:tls";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { HostCommandRunner } from "../contracts.js";
import { HostCommandError, runHostCommand } from "../process-runner.js";
import { ANOTHER_TEST_KEY, TEST_ADDRESS, TEST_CERTIFICATE, TEST_KEY } from "./certificate.test-support.js";
import { createSelfSignedCertificate } from "./self-signed-certificate.js";

const hasOpenssl = spawnSync("openssl", ["version"]).status === 0;

describe("createSelfSignedCertificate", () => {
  let directory: string;
  let certificatePath: string;
  let keyPath: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "osinara-certificate-"));
    certificatePath = join(directory, "certificate.pem");
    keyPath = join(directory, "key.pem");
  });
  afterEach(async () => await rm(directory, { force: true, recursive: true }));

  /** Writes a ready pair where the command line says; the key is readable by everyone on purpose. */
  const openssl = (key = TEST_KEY) => vi.fn<HostCommandRunner>(async ({ args }) => {
    await writeFile(args[args.indexOf("-keyout") + 1]!, key, { mode: 0o644 });
    await writeFile(args[args.indexOf("-out") + 1]!, TEST_CERTIFICATE);
    return Buffer.from("");
  });
  const create = (run: HostCommandRunner, now?: () => Date) =>
    createSelfSignedCertificate({ certificatePath, ip: TEST_ADDRESS, keyPath, ...(now === undefined ? {} : { now }), run });

  it("makes the pair once and keeps it afterwards", async () => {
    const run = openssl();
    await expect(create(run)).resolves.toEqual({ certificatePem: TEST_CERTIFICATE, created: true });
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
    await expect(create(run)).resolves.toEqual({ certificatePem: TEST_CERTIFICATE, created: false });
    expect(run).toHaveBeenCalledTimes(1);
    expect(await readdir(directory)).toHaveLength(2);
  });

  it.each([
    ["the key is of another certificate", TEST_CERTIFICATE, ANOTHER_TEST_KEY],
    ["the certificate is damaged", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", TEST_KEY],
    ["the key is empty after a power loss", TEST_CERTIFICATE, ""],
  ])("replaces the pair when %s", async (_case, certificate, key) => {
    await writeFile(certificatePath, certificate);
    await writeFile(keyPath, key);
    await expect(create(openssl())).resolves.toMatchObject({ created: true });
    expect(await readFile(keyPath, "utf8")).toBe(TEST_KEY);
  });

  it("does not leave a person with a pair that ends soon", async () => {
    await writeFile(certificatePath, TEST_CERTIFICATE);
    await writeFile(keyPath, TEST_KEY);
    const run = openssl();
    // The new pair is the same one here, so the attempt itself is what shows the decision.
    await expect(create(run, () => new Date("2126-06-01T00:00:00Z"))).rejects.toMatchObject({
      code: "OSINARA_INSTALL_CERTIFICATE_FAILED",
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("keeps the working pair and cleans up when openssl fails or makes something unusable", async () => {
    const failure = new HostCommandError("OSINARA_INSTALL_HOST_COMMAND_FAILED", "Команда openssl завершилась с ошибкой", {
      command: "openssl", exitCode: 1, signal: null, stderr: "unable to write", timedOut: false,
    });
    const broken = vi.fn<HostCommandRunner>(async ({ args }) => {
      await writeFile(args[args.indexOf("-keyout") + 1]!, TEST_KEY);
      throw failure;
    });
    await expect(create(broken)).rejects.toMatchObject({
      cause: { message: expect.stringContaining("unable to write") },
      code: "OSINARA_INSTALL_CERTIFICATE_FAILED",
    });
    await expect(create(openssl(ANOTHER_TEST_KEY))).rejects.toMatchObject({ code: "OSINARA_INSTALL_CERTIFICATE_FAILED" });
    expect(await readdir(directory)).toEqual([]);
  });

  it.runIf(hasOpenssl)("makes a certificate both Telegram and ordinary clients accept for the address", async () => {
    const { certificatePem } = await createSelfSignedCertificate({ certificatePath, ip: "1.2.3.4", keyPath, run: runHostCommand });
    const certificate = new X509Certificate(certificatePem);
    const peer = { subject: { CN: "1.2.3.4" }, subjectaltname: certificate.subjectAltName } as unknown as PeerCertificate;

    expect(certificate.subject).toBe("CN=1.2.3.4");
    expect(checkServerIdentity("1.2.3.4", peer)).toBeUndefined();
    expect(certificate.verify(certificate.publicKey)).toBe(true);
    const years = (Date.parse(certificate.validTo) - Date.now()) / (365 * 24 * 3_600_000);
    expect(years).toBeGreaterThan(9.9);
    expect((await stat(keyPath)).mode & 0o777).toBe(0o600);
  });
});
