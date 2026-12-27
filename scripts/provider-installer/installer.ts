/**
 * `osinara install`: one command that is right whatever state the server is in.
 *
 * Exports:
 * - `runInstaller`: looks at what is on the server, then installs, continues, starts over or changes
 *   nothing, and ends with the owner's link.
 *
 * Key constructs:
 * - `settleExisting`: every leftover of an earlier attempt is resolved before the first question.
 * - The deploy lock is held while files and containers change, because the update timer of a continued
 *   installation may already be running.
 */
import { hostname as machineName } from "node:os";

import type { InternalSecrets } from "./contracts.js";
import { generateInternalSecrets } from "./configuration.js";
import { InstallerError, isInstallerError } from "./errors.js";
import { redactEnvironment } from "./environment-redaction.js";
import { DEPLOY_LOCK_PATH, ENV_PATH, INSTALL_LOCK_PATH } from "./host-layout.js";
import { askAnswers, confirmTakeover, findPublicIpv4 } from "./install/answers.js";
import { stopForNow, withoutSavedAnswers, type InstallContext } from "./install/context.js";
import { createDockerStack, type DockerStack } from "./install/docker-stack.js";
import { connectOwner } from "./install/owner-link.js";
import { buildEnvironment, buildModelConfig, releaseFiles, tlsFiles } from "./install/release-files.js";
import { prepareServer, readPorts } from "./install/server-check.js";
import { rethrowIfStopped } from "./install/retry.js";
import { readEnvironmentValue, registerWebhook, runInstallation } from "./install/steps.js";
import { acquireDeployLock, acquireInstallationLock } from "./installation-lock.js";
import { inspectDocker, isVersionAtLeast } from "./docker-setup/docker-status.js";
import { classifyInstallation, type InstallationClassification } from "./state/classify-installation.js";
import { pathOn, unlessAbsent } from "./state/durable-files.js";
import { collectInstallationFacts } from "./state/installation-facts.js";
import { readInstallationState, type InstallationState } from "./state/installation-state.js";
import { readOwnerPresence } from "./state/owner-presence.js";
import { removeLeftoverFiles, removeUnfinishedInstallation } from "./state/remove-unfinished.js";
import { restageRelease, stageInstallation } from "./state/stage-directory.js";
import { deleteTelegramWebhook, readTelegramWebhook, telegramWebhookUrl } from "./telegram-webhook.js";

const TOKEN_REJECTED_CODE = "OSINARA_INSTALL_TELEGRAM_TOKEN_REJECTED";

export interface InstallerLocks {
  readonly deploy: () => Promise<() => Promise<void>>;
  readonly install: () => Promise<() => Promise<void>>;
}

const PRODUCTION_LOCKS: InstallerLocks = {
  deploy: () => acquireDeployLock(DEPLOY_LOCK_PATH),
  install: () => acquireInstallationLock(INSTALL_LOCK_PATH),
};

/** A lock that could not be released never hides why the work itself has stopped. */
async function underLock(acquire: () => Promise<() => Promise<void>>, work: () => Promise<void>): Promise<void> {
  const release = await acquire();
  try {
    await work();
  } catch (error) {
    await release().catch(() => undefined);
    throw error;
  }
  await release();
}

type Starting = { readonly kind: "installed" } | { readonly kind: "new" } | { readonly kind: "resume"; readonly state: InstallationState };

async function classify({ host, run }: InstallContext): Promise<InstallationClassification> {
  return classifyInstallation(await collectInstallationFacts({ host, run }));
}

async function startOver(
  context: InstallContext, stack: DockerStack, locks: InstallerLocks, keepCertificates: boolean,
): Promise<void> {
  const { host, log, progress, run, telegram } = context;
  // A damaged file must not close the only way out of it: without a token there is no webhook to remove.
  const token = await readEnvironmentValue(context, "TELEGRAM_BOT_TOKEN").catch(() => null);
  // The update timer of an installation that got far enough is already running.
  await underLock(locks.deploy, () => progress.step("Убираю незаконченную установку", async () => {
    const { kept } = await removeUnfinishedInstallation({
      findOwner: stack.findOwner,
      host,
      keepCertificates,
      log,
      run,
      webhook: {
        currentUrl: async () => {
          if (token === null) return null;
          try {
            return (await readTelegramWebhook(token, telegram)).url;
          } catch (error) {
            // A revoked token has no webhook to protect and must not block starting over.
            if (isInstallerError(error) && error.code === TOKEN_REJECTED_CODE) return null;
            throw error;
          }
        },
        remove: async () => {
          if (token !== null) await deleteTelegramWebhook(token, telegram);
        },
      },
    });
    log.write("UNFINISHED_REMOVED", { kept });
  }));
}

function describeUnfinished({ output }: InstallContext, state: InstallationState): void {
  const startedAt = new Date(state.startedAt).toLocaleString("ru-RU", { dateStyle: "long", timeStyle: "short", timeZone: "UTC" });
  output.heading("На этом сервере есть незаконченная установка");
  output.info(`Начата ${startedAt} по UTC, адрес https://${state.hostname}. Ответы на вопросы и скачанные части сохранились.`);
}

/** Leaves only three possibilities for the rest of the program. */
async function settleExisting(context: InstallContext, stack: DockerStack, locks: InstallerLocks): Promise<Starting> {
  const { host, log, output, prompts, run } = context;
  const found = await classify(context);
  log.write("INSTALLATION_FOUND", { found });
  switch (found.kind) {
    case "new":
      return { kind: "new" };
    case "already-installed":
      return { kind: "installed" };
    case "abandoned-files":
      await removeLeftoverFiles({ host, log, run });
      return await settleExisting(context, stack, locks);
    case "removal-interrupted":
      await startOver(context, stack, locks, found.keepCertificates);
      return await settleExisting(context, stack, locks);
    case "foreign-resources":
      throw new InstallerError(
        "OSINARA_INSTALL_FOREIGN_RESOURCES",
        `На сервере уже есть то, что могло остаться от другой Osinara: ${found.names.join(", ")}. Программа ничего не изменила`,
        { hint: "Если это нужные данные, не удаляйте их и возьмите для новой установки другой сервер. Если не нужны, удалите: контейнер — docker rm -f ИМЯ, данные — docker volume rm ИМЯ, сеть — docker network rm ИМЯ. Затем повторите ту же команду" },
      );
    case "resume": {
      describeUnfinished(context, found.state);
      const next = await prompts.select("Что делаем?", [
        { label: "Продолжить с места остановки", value: "continue" },
        { label: "Начать заново: удалить незаконченное и ответить на вопросы ещё раз", value: "over" },
        { label: "Выйти, ничего не меняя", value: "exit" },
      ], { defaultValue: "continue" });
      if (next === "exit") throw stopForNow();
      if (next === "continue") return { kind: "resume", state: found.state };
      // Let's Encrypt gives one name only a few certificates a week, so issued ones are kept.
      await startOver(context, stack, locks, true);
      return await settleExisting(context, stack, locks);
    }
  }
}

function internalSecrets({ generateSecret, log }: InstallContext): InternalSecrets {
  const secrets = generateInternalSecrets(generateSecret);
  for (const secret of Object.values(secrets)) log.redact(secret);
  return secrets;
}

async function askAndStage(context: InstallContext): Promise<InstallationState> {
  const { bundle, host, newInstallId, now, output } = context;
  const publicIpv4 = await findPublicIpv4(context);
  output.info("Понадобятся токен бота из @BotFather и ключ поставщика модели. Где их взять, подскажу по ходу.");
  const { address, bot, groqApiKey, model } = await askAnswers(context, {
    publicIpv4, readPorts: () => readPorts(context),
  });
  const state: InstallationState = {
    addressKind: address.kind,
    cliVersion: bundle.version,
    hostname: address.hostname,
    installId: newInstallId(),
    lastError: null,
    phase: "staged",
    releaseVersion: bundle.version,
    schemaVersion: 1,
    startedAt: now().toISOString(),
    tlsMode: address.tlsMode,
    webhookAttemptedAt: null,
  };
  await stageInstallation({
    environment: buildEnvironment({
      botToken: bot.token,
      botUsername: bot.username,
      groqApiKey,
      hostname: address.hostname,
      modelApiKey: model.apiKey,
      publicIpv4,
      secrets: internalSecrets(context),
    }),
    host,
    modelConfig: buildModelConfig(model, groqApiKey !== null),
    release: releaseFiles(bundle),
    state,
    tlsFiles: tlsFiles(bundle, address),
  });
  return state;
}

/** Until the files are written, a stopped program must not promise to continue. */
async function beforeFiles<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw withoutSavedAnswers(error);
  }
}

/** Since this installation was interrupted, its bot may have started a new life on another server. */
async function requireOwnBot(context: InstallContext, state: InstallationState): Promise<InstallationState> {
  const bot = {
    token: await readEnvironmentValue(context, "TELEGRAM_BOT_TOKEN"),
    username: await readEnvironmentValue(context, "TELEGRAM_BOT_USERNAME"),
  };
  const publicIpv4 = await readEnvironmentValue(context, "OSINARA_SERVER_ADDRESSES");
  if (await confirmTakeover(context, bot, { hostname: state.hostname, publicIpv4 })) return state;
  throw stopForNow();
}

/** The program always carries its own release; an unfinished installation moves to it, never back. */
async function catchUpRelease(context: InstallContext, state: InstallationState): Promise<InstallationState> {
  const { bundle, host, log } = context;
  if (bundle.version === state.releaseVersion || !isVersionAtLeast(bundle.version, state.releaseVersion)) return state;
  log.write("RELEASE_RESTAGED", { from: state.releaseVersion, to: bundle.version });
  return await restageRelease({
    host,
    release: releaseFiles(bundle),
    tlsFiles: tlsFiles(bundle, { hostname: state.hostname, kind: state.addressKind, tlsMode: state.tlsMode }),
  });
}

/** Secrets of an earlier run are not known to this run's log until they are named. */
async function redactInstalled({ host, log }: InstallContext): Promise<void> {
  const environment = await unlessAbsent(() => host.fs.readFile(pathOn(host, ENV_PATH)));
  if (environment !== null) redactEnvironment(log, environment);
}

/** Another program with the same token may have taken the bot; only a question can bring it back. */
async function offerBotBack(context: InstallContext): Promise<void> {
  const { host, output, telegram } = context;
  const state = await readInstallationState(host);
  // A host set up by hand has no record of its address, so nothing is assumed about it.
  if (state === null) return;
  const token = await readEnvironmentValue(context, "TELEGRAM_BOT_TOKEN");
  const { url } = await readTelegramWebhook(token, telegram);
  if (url === telegramWebhookUrl(state.hostname)) return;
  output.warning(`Telegram отправляет сообщения бота не сюда, а ${url === "" ? "никуда" : `на ${URL.parse(url)?.host ?? "другой адрес"}`}`);
  if (!await context.prompts.confirm("Вернуть бота на этот сервер?", { defaultAnswer: false })) return;
  await registerWebhook(context, state);
  output.success("Готово, сообщения снова приходят сюда");
}

/** Changes nothing on a working server; without an owner it still gives the missing link. */
async function greetInstalled(context: InstallContext, stack: DockerStack): Promise<void> {
  const { output } = context;
  output.success("Osinara на этом сервере уже установлена, ничего не изменено");
  try {
    await offerBotBack(context);
  } catch (error) {
    // Being unable to ask Telegram says nothing about an installation that is complete.
    rethrowIfStopped(context, error);
    output.failure(error);
  }
  // Asked of the running database only: `findOwner` would start a stopped one.
  if ((await readOwnerPresence(context.run)).kind === "absent") {
    await connectOwner(context, stack);
    return;
  }
  output.info("Как она себя чувствует: sudo osinara doctor. Обновления бот предлагает сам, в личных сообщениях.");
}

export async function runInstaller(context: InstallContext, locks: InstallerLocks = PRODUCTION_LOCKS): Promise<void> {
  const { bundle, log, output } = context;
  const stack = createDockerStack(context);
  log.write("INSTALL_STARTED", { machine: machineName(), version: bundle.version });

  await underLock(locks.install, async () => {
    await redactInstalled(context);
    // What is on the server is known only to a Docker that answers, so another one is settled first.
    const docker = await inspectDocker({ host: context.setupHost, run: context.run });
    const dockerAnswers = docker.kind === "ready" || docker.kind === "absent";
    if (!dockerAnswers) {
      await prepareServer(context, await readInstallationState(context.host) === null ? "first" : "continued");
    }
    let starting = await settleExisting(context, stack, locks);
    if (starting.kind === "installed") return await greetInstalled(context, stack);
    const isNew = starting.kind === "new";
    if (dockerAnswers) {
      const preparation = prepareServer(context, isNew ? "first" : "continued");
      await (isNew ? beforeFiles(preparation) : preparation);
    }
    // Volumes of an earlier Osinara become visible only once Docker runs.
    if (docker.kind === "absent" && starting.kind === "new") starting = await settleExisting(context, stack, locks);
    if (starting.kind === "installed") return await greetInstalled(context, stack);

    const state = starting.kind === "new"
      ? await beforeFiles(askAndStage(context))
      : await requireOwnBot(context, starting.state);
    await underLock(locks.deploy, async () => {
      output.heading("Установка");
      output.info("Займёт 5–20 минут, дольше всего скачивание. Если связь прервётся, повторите ту же команду: продолжу с этого места.");
      await runInstallation(context, stack, await catchUpRelease(context, state));
    });
    await connectOwner(context, stack);
  });
}
