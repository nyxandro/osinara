/**
 * From files on the disk to a working assistant.
 *
 * Exports:
 * - `runInstallation`: every remaining step in order. Each one looks at what is already done, so the
 *   function is the same for a new installation and for a continued one.
 * - `registerWebhook`: tells Telegram where this installation lives.
 * - `readEnvironmentValue`: one value of this installation's `.env`.
 * - `explainReplacedToken`: what to do when the recorded bot token has stopped working.
 */
import { join } from "node:path";

import { explanationError } from "../address/explanation.js";
import { waitForTrustedHttps } from "../address/https-proof.js";
import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError, isInstallerError } from "../errors.js";
import { ENV_PATH, releaseDirectory, RELEASE_ENV_NAME } from "../host-layout.js";
import { pullImages } from "../images/image-pull.js";
import { waitForMemoryModel } from "../images/memory-model.js";
import { pathOn } from "../state/durable-files.js";
import { updateInstallationState, type InstallationState } from "../state/installation-state.js";
import { configureTelegramWebhook } from "../telegram-webhook.js";
import { enableUpdater, ensureUpdaterFromImage } from "../updater-installation.js";
import { ownCertificate, proveAddress } from "./address-proof.js";
import type { InstallContext } from "./context.js";
import type { DockerStack } from "./docker-stack.js";
import { environmentValue } from "./release-files.js";
import { attemptStep } from "./retry.js";

const TOKEN_REJECTED_CODE = "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED";
const FINAL_HTTPS_TIMEOUT_MS = 90_000;

export async function readEnvironmentValue(context: Pick<InstallContext, "host">, name: string): Promise<string> {
  return environmentValue(await context.host.fs.readFile(pathOn(context.host, ENV_PATH)), name);
}

/** Trying again would send the same token: a new one is asked for only at the beginning. */
export function explainReplacedToken(error: unknown): unknown {
  if (!isInstallerError(error) || error.code !== TOKEN_REJECTED_CODE) return error;
  return new InstallerError(TOKEN_REJECTED_CODE, error.explanation, {
    cause: technicalCause(error),
    hint: "Похоже, токен заменили уже после вашего ответа. Остановитесь, повторите команду установки, выберите «Начать заново» и введите новый токен. Скачанное сохранится",
  });
}

async function appImageOf({ host }: InstallContext, state: InstallationState): Promise<string> {
  const path = join(pathOn(host, releaseDirectory(state.releaseVersion)), RELEASE_ENV_NAME);
  return environmentValue(await host.fs.readFile(path), "OSINARA_APP_IMAGE");
}

export async function registerWebhook(context: InstallContext, state: InstallationState): Promise<void> {
  await configureTelegramWebhook({
    ...context.telegram,
    certificatePem: await ownCertificate(context, state),
    hostname: state.hostname,
    secretToken: await readEnvironmentValue(context, "TELEGRAM_WEBHOOK_SECRET_TOKEN"),
    token: await readEnvironmentValue(context, "TELEGRAM_BOT_TOKEN"),
  });
}

export async function runInstallation(
  context: InstallContext, stack: DockerStack, initial: InstallationState,
): Promise<InstallationState> {
  const { engine, host, log, monotonicClock, now, requestHealth, run, signal, sleep } = context;
  const publicIpv4 = await readEnvironmentValue(context, "OSINARA_SERVER_ADDRESSES");
  let state = await proveAddress(context, stack, initial, publicIpv4);

  await attemptStep(context, "images", "Скачиваю Osinara, около 1,5 ГБ", async (step) => {
    const images = await stack.applicationImages();
    await pullImages({ client: engine, clock: monotonicClock, images, log, signal, sleep, step });
  });
  await attemptStep(context, "updater", "Настраиваю автоматические обновления", async () => {
    await ensureUpdaterFromImage({
      appImage: await appImageOf(context, state),
      host,
      installationStartedAt: new Date(state.startedAt),
      releaseVersion: state.releaseVersion,
      run,
    });
  });
  await attemptStep(context, "memory-model", "Готовлю поиск по памяти, около 470 МБ", async (step) => {
    await stack.memoryModel.start();
    const { containerHealth, downloadedBytes, recentLogs } = stack.memoryModel;
    await waitForMemoryModel({ clock: monotonicClock, containerHealth, downloadedBytes, log, recentLogs, signal, sleep, step });
  });

  // From here on the database may exist, and its password can no longer be replaced.
  state = await updateInstallationState(host, { phase: state.phase === "staged" ? "data-started" : state.phase });
  await attemptStep(context, "services", "Запускаю Osinara", async () => {
    await stack.startApplication();
    await enableUpdater(run);
  });
  await attemptStep(context, "final-https", "Проверяю, что Osinara отвечает", async () => {
    const proof = await waitForTrustedHttps({
      attemptStartedAt: now(),
      ca: await ownCertificate(context, state),
      clock: now,
      expect: "healthy",
      hostname: state.hostname,
      onWait: ({ last }) => log.write("FINAL_HTTPS_WAIT", { last }),
      readProxyLogs: state.tlsMode === "managed" ? stack.proxyLogs : null,
      requestHealth,
      sleep,
      timeoutMs: FINAL_HTTPS_TIMEOUT_MS,
    });
    if (!proof.ok) throw explanationError(proof.failure);
  });

  // Written first: "start over" is allowed without asking the database only while this is empty.
  state = await updateInstallationState(host, { webhookAttemptedAt: state.webhookAttemptedAt ?? now().toISOString() });
  await attemptStep(context, "webhook", "Подключаю Telegram", async () => {
    await registerWebhook(context, state).catch((error: unknown) => { throw explainReplacedToken(error); });
  });
  return await updateInstallationState(host, { lastError: null, phase: "done" });
}

