/**
 * Root/Linux production status, doctor, logs, restart, and owner-bootstrap operations.
 *
 * Exports:
 * - `OperationalHostIdentity`: injectable host identity required by the operational guard.
 * - `assertOperationalHost` / `assertCurrentHost`: fail-fast root/Linux identity guard.
 * - `requireFinishedInstallation`: there is an Osinara here and its installation has ended.
 * - `requireExactHealthyResponse`: redirect-free exact-URL health validation.
 * - `OperationalDependencies` / `createProductionOperationalCommands`: secret-free operational actions
 *   for an installed host.
 *
 * Key constructs:
 * - TLS commands touch the bundled Traefik project only in `managed` mode; `external` leaves the
 *   operator's proxy alone. Application files are those of the release `current` selects, and a
 *   restart waits out a running update instead of racing the release controller.
 * - `doctor` performs every check and reports each one; a failed check is its result, not an error.
 * - An unfinished installation is continued by its own command. Restarting it here would create the
 *   database behind the back of the record that says there is none.
 */
import { lstat, readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import { z } from "zod";

import { parseModelProviderConfigBytes } from "../model-config/schema.js";
import { explanationError } from "./address/explanation.js";
import { requestPublicHealth, waitForTrustedHttps, type RequestPublicHealth } from "./address/https-proof.js";
import {
  checkInstalledAddress,
  checkTelegramDelivery,
  restoreTelegramWebhook,
  type AddressFinding,
  type InstalledAddress,
} from "./address/installed-address.js";
import {
  readInstalledAddress,
  readInstalledEnvironment,
  requireManagedFile,
  UPDATE_JOURNAL_HINT,
} from "./address/installed-files.js";
import { buildOwnerBootstrapOutput } from "./configuration.js";
import type { HostCommandRunner, InstallLog, TlsMode } from "./contracts.js";
import { technicalCause } from "./docker-setup/command-failure.js";
import { redactEnvironment } from "./environment-redaction.js";
import { describeError, InstallerError, isInstallerError } from "./errors.js";
import { parseBootstrapProcessOutput } from "./host-contracts.js";
import {
  BACKUPS_DIR,
  BASE_DIR,
  DEPLOY_LOCK_PATH,
  ENV_PATH,
  MODEL_CONFIG_PATH,
  TLS_COMPOSE_PATH,
  TLS_ENV_PATH,
  resolveCurrentRelease,
  type CurrentRelease,
} from "./host-layout.js";
import { explainDockerFailure } from "./install/docker-failure.js";
import { withDeployLock } from "./installation-lock.js";
import { defaultTelegramTransport, type TelegramTransport } from "./network-adapters.js";
import type { OperationalCommandOperations } from "./operational-commands.js";
import { gigabytes } from "./preflight/host-checks.js";
import { createHostFiles } from "./preflight/host-files.js";
import { HostCommandError, runHostCommand } from "./process-runner.js";
import { describeServiceTroubles, parseServiceStates, type ServiceState } from "./service-states.js";
import { PRODUCTION_HOST, unlessAbsent } from "./state/durable-files.js";
import { readInstallationState, type InstallationState } from "./state/installation-state.js";
import { readTelegramWebhook } from "./telegram-webhook.js";
import { assertUpdaterActive } from "./updater-installation.js";

const LOCAL_HEALTH_URL = "http://127.0.0.1:8082/v1/health";
const HEALTH_TIMEOUT_MS = 10_000;
/** Longer than the ten minutes Compose itself waits for the services to become healthy. */
const COMPOSE_TIMEOUT_MS = 15 * 60 * 1_000;
const DOCKER_INFO_TIMEOUT_MS = 30_000;
/** Traefik needs a few seconds after its own start to notice that Osinara is back. */
const PUBLIC_RECOVERY_TIMEOUT_MS = 60_000;
/** The runner keeps at most 1 MB of output, and one line of Traefik's access log takes about 1 KB. */
const PROXY_LOG_LINES = 500;
/** An update downloads its images and saves a copy of the data before it removes anything. */
const MINIMUM_FREE_DISK_BYTES = 5 * 1024 ** 3;
const INSTALL_COMMAND = "curl -fsSL https://github.com/nyxandro/osinara/releases/latest/download/install.sh | bash";

/** `scripts/create-bootstrap-code.ts` refuses a second owner with it. */
const FOREIGN_WEBHOOK_CODE = "OSINARA_TELEGRAM_WEBHOOK_FOREIGN";
const OWNER_EXISTS_CODE = "AGENT_OWNER_ALREADY_EXISTS";

const manifestSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+$/u) });

export interface OperationalHostIdentity {
  readonly gid: number | undefined;
  readonly platform: string;
  readonly uid: number | undefined;
}

export interface OperationalDependencies {
  /** Free space of the disk that holds this folder; null when the folder does not exist. */
  readonly freeDiskBytes: (path: string) => Promise<number | null>;
  /** Receives what the results leave out: technical causes of failed checks. */
  readonly log: InstallLog;
  readonly now: () => Date;
  readonly requestHealth: RequestPublicHealth;
  readonly run: HostCommandRunner;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly telegram: TelegramTransport;
}

interface Check {
  readonly detail?: string;
  readonly hint?: string;
  readonly ok: boolean;
  readonly title: string;
}

/** Rejects unsupported hosts before reading installation files or invoking Docker. */
export function assertOperationalHost(identity: OperationalHostIdentity): void {
  if (identity.platform !== "linux" || identity.uid !== 0 || identity.gid !== 0) {
    throw new InstallerError(
      "OSINARA_OPERATION_HOST_UNSUPPORTED",
      "Эта команда работает только на сервере с Osinara и с правами администратора",
      { hint: "Повторите её с sudo в начале, например: sudo osinara status" },
    );
  }
}

export function assertCurrentHost(): void {
  assertOperationalHost({ gid: process.getgid?.(), platform: process.platform, uid: process.getuid?.() });
}

/** Requires a successful response from the exact URL without following redirects. */
export async function requireExactHealthyResponse(
  url: string,
  fetchImplementation: typeof fetch,
): Promise<void> {
  try {
    const response = await fetchImplementation(url, {
      redirect: "error",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (!response.ok || response.url !== url) {
      throw new Error(`health contract mismatch: status=${response.status} exactUrl=${response.url === url}`);
    }
  } catch (error) {
    throw new InstallerError("OSINARA_OPERATION_HEALTH_FAILED", "Osinara не отвечает внутри сервера", {
      cause: error,
      hint: "Причину покажет журнал: osinara logs",
    });
  }
}

async function readRelease(release: CurrentRelease): Promise<{ version: string }> {
  const bytes = await requireManagedFile(release.manifestPath, 0o644);
  try {
    return { version: manifestSchema.parse(JSON.parse(bytes.toString("utf8"))).version };
  } catch (error) {
    throw new InstallerError("OSINARA_OPERATION_MANIFEST_INVALID", "Описание установленной версии повреждено", {
      cause: error,
      hint: UPDATE_JOURNAL_HINT,
    });
  }
}

async function readModel(): Promise<{ model: string; provider: string }> {
  const bytes = await requireManagedFile(MODEL_CONFIG_PATH, 0o644);
  try {
    const config = parseModelProviderConfigBytes(bytes);
    return { model: config.agent.models.primary.id, provider: config.provider };
  } catch (error) {
    throw new InstallerError("OSINARA_OPERATION_MODEL_CONFIG_INVALID", "Настройки модели повреждены", {
      cause: error,
      hint: "Верните прежнее содержимое /opt/osinara/agent-model-providers.json",
    });
  }
}

function addressFields({ hostname, mode }: InstalledAddress): { address: string; tlsMode: TlsMode } {
  return { address: `https://${hostname}`, tlsMode: mode };
}

async function readInstallation(release: CurrentRelease) {
  const [version, model, address] = await Promise.all([readRelease(release), readModel(), readInstalledAddress()]);
  return { address, metadata: { ...addressFields(address), ...model, ...version } };
}

/** Null for a finished installation, also for one made before the record existed. */
async function readUnfinishedInstallation(): Promise<InstallationState | null> {
  const state = await readInstallationState(PRODUCTION_HOST);
  if (state === null || state.phase === "done") return null;
  // Only an approved update makes a backup, and nobody can approve one in an unfinished installation.
  const backups = await unlessAbsent(() => readdir(BACKUPS_DIR));
  return backups !== null && backups.length > 0 ? null : state;
}

async function requireInstallation(): Promise<void> {
  if (await unlessAbsent(() => lstat(BASE_DIR)) !== null) return;
  throw new InstallerError("OSINARA_NOT_INSTALLED", "Osinara на этом сервере не установлена", {
    hint: `Установить её можно командой: ${INSTALL_COMMAND}`,
  });
}

export async function requireFinishedInstallation(): Promise<void> {
  await requireInstallation();
  const unfinished = await readUnfinishedInstallation();
  if (unfinished === null) return;
  const { lastError } = unfinished;
  throw new InstallerError(
    "OSINARA_INSTALL_UNFINISHED",
    `Установка не закончена${lastError === null ? "" : `, последняя ошибка: ${lastError.code}`}`,
    { hint: `Повторите команду установки, она продолжит с места остановки: ${INSTALL_COMMAND}` },
  );
}

function productionDependencies(): Omit<OperationalDependencies, "log"> {
  const files = createHostFiles();
  return {
    freeDiskBytes: async (path) => (await files.filesystem(path))?.freeBytes ?? null,
    now: () => new Date(),
    requestHealth: requestPublicHealth,
    run: runHostCommand,
    sleep: async (milliseconds) => await delay(milliseconds),
    telegram: defaultTelegramTransport(),
  };
}

/** Operations never return environment contents or raw container configuration. */
export function createProductionOperationalCommands(
  overrides: Partial<OperationalDependencies> & Pick<OperationalDependencies, "log">,
): OperationalCommandOperations {
  const { freeDiskBytes, log, now, requestHealth, run, sleep, telegram } = { ...productionDependencies(), ...overrides };

  const compose = async (file: string, envFiles: readonly string[], args: readonly string[]): Promise<Buffer> =>
    await run({
      args: ["compose", ...envFiles.flatMap((path) => ["--env-file", path]), "--file", file, ...args],
      command: "docker",
      timeoutMs: COMPOSE_TIMEOUT_MS,
    });
  const applicationCompose = (release: CurrentRelease, args: readonly string[]): Promise<Buffer> =>
    compose(release.composePath, [ENV_PATH, release.releaseEnvPath], args);
  const tlsCompose = (args: readonly string[]): Promise<Buffer> => compose(TLS_COMPOSE_PATH, [TLS_ENV_PATH], args);
  const logArguments = (lines: number): string[] =>
    ["logs", "--no-color", "--no-log-prefix", "--tail", String(lines)];
  const readProxyLogs = async (): Promise<string> => (await tlsCompose(logArguments(PROXY_LOG_LINES))).toString("utf8");
  /** What a person reads when Docker refuses; `action` continues the phrase "Не удалось…". */
  const explained = async <T>(action: string, perform: () => Promise<T>): Promise<T> => {
    try {
      return await perform();
    } catch (error) {
      if (error instanceof HostCommandError && error.stderr.includes(OWNER_EXISTS_CODE)) {
        throw new InstallerError("OSINARA_OWNER_EXISTS", "У бота уже есть владелец, новая ссылка не нужна", {
          cause: technicalCause(error),
          hint: "Пишите боту с того же аккаунта Telegram, с которого открывали первую ссылку",
        });
      }
      throw explainDockerFailure(error, action, log.path);
    }
  };
  const requireLocalHealth = (): Promise<void> => requireExactHealthyResponse(LOCAL_HEALTH_URL, globalThis.fetch);

  /** A failure becomes a line of the report; what it hides from the person goes to the log. */
  const performCheck = async (title: string, examine: () => Promise<string | void>): Promise<Check> => {
    try {
      const detail = await examine();
      return { ...(typeof detail === "string" ? { detail } : {}), ok: true, title };
    } catch (error) {
      log.write("CHECK_FAILED", { error, title });
      const { explanations, hint } = describeError(error);
      return { detail: explanations.join(". "), hint: hint ?? `Подробности записаны в ${log.path}`, ok: false, title };
    }
  };
  const requireFinding = (finding: AddressFinding): string => {
    if (!finding.ok) throw explanationError(finding);
    return finding.detail;
  };

  const examineServices = async (project: (args: readonly string[]) => Promise<Buffer>): Promise<string> => {
    let expected: string[];
    let found: ServiceState[];
    try {
      expected = (await project(["config", "--services"])).toString("utf8").split("\n").filter((name) => name !== "");
      found = parseServiceStates(await project(["ps", "--all", "--format", "json"]));
    } catch (error) {
      throw new InstallerError("OSINARA_DOCTOR_DOCKER_FAILED", "Docker не ответил, какие службы запущены", {
        cause: technicalCause(error),
        hint: "Проверьте, что Docker запущен: systemctl status docker. Запустить его: systemctl start docker",
      });
    }
    const troubles = describeServiceTroubles(expected, found).map(({ description }) => description);
    if (troubles.length === 0) return `работают все, ${expected.length}`;
    throw new InstallerError("OSINARA_DOCTOR_SERVICES_DOWN", troubles.join("; "), {
      hint: "Если что-то ещё запускается, подождите две минуты. Иначе перезапустите: osinara restart. Причину остановки покажет журнал: osinara logs",
    });
  };

  /** Images may live on another disk than the data. A Docker that is down has its own line in the report. */
  const readDiskFolders = async (): Promise<readonly string[]> => {
    try {
      const answer = await run({
        args: ["info", "--format", "{{.DockerRootDir}}"],
        command: "docker",
        timeoutMs: DOCKER_INFO_TIMEOUT_MS,
      });
      return [BASE_DIR, answer.toString("utf8").trim()].filter((path) => path !== "");
    } catch {
      return [BASE_DIR];
    }
  };
  const examineDisk = async (): Promise<string> => {
    const disks = await Promise.all((await readDiskFolders()).map(async (path) => ({ free: await freeDiskBytes(path), path })));
    const [tightest] = disks
      .flatMap(({ free, path }) => free === null ? [] : [{ free, path }])
      .sort((left, right) => left.free - right.free);
    if (tightest === undefined) throw new Error(`${BASE_DIR} does not exist`);
    if (tightest.free >= MINIMUM_FREE_DISK_BYTES) return `свободно ${gigabytes(tightest.free)}`;
    const { free, path } = tightest;
    throw new InstallerError("OSINARA_DOCTOR_DISK_LOW", `на диске с папкой ${path} свободно только ${gigabytes(free)}`, {
      hint: `Освободите место, чтобы осталось не меньше ${gigabytes(MINIMUM_FREE_DISK_BYTES)}: иначе обновления остановятся, а потом и сам бот. Что занимает место, покажет: du -xhd2 / | sort -h | tail`,
    });
  };

  const examineInstallation = async () => {
    const release = await resolveCurrentRelease();
    const [version, model, address, ...others] = await Promise.allSettled([
      readRelease(release),
      readModel(),
      readInstalledAddress(),
      requireManagedFile(ENV_PATH, 0o600),
      requireManagedFile(release.releaseEnvPath, 0o600),
      requireManagedFile(release.composePath, 0o644),
    ]);
    const tls = address.status === "fulfilled" ? address.value : null;
    if (tls?.mode === "managed") others.push(...await Promise.allSettled([requireManagedFile(TLS_COMPOSE_PATH, 0o644)]));
    const broken = [version, model, address, ...others]
      .flatMap((result) => result.status === "rejected" ? [result.reason as unknown] : []);
    const files = await performCheck("Файлы Osinara", async () => {
      if (broken.length === 0) return;
      if (broken.length === 1) throw broken[0];
      const troubles = broken.map(describeError);
      throw new InstallerError(
        "OSINARA_DOCTOR_FILES_BROKEN",
        troubles.flatMap(({ explanations }) => explanations).join("; "),
        { cause: new AggregateError(broken), hint: [...new Set(troubles.flatMap(({ hint }) => hint ?? []))].join(". ") },
      );
    });
    // The address decides what can be checked; its own trouble is already told by the line about files.
    const withAddress = (examine: (known: InstalledAddress) => Promise<string>) => async (): Promise<string> => {
      if (tls !== null) return await examine(tls);
      throw new InstallerError("OSINARA_DOCTOR_CHECK_SKIPPED", "не проверено, потому что неизвестен адрес бота", {
        hint: "Сначала исправьте то, что написано в строке «Файлы Osinara»",
      });
    };
    const checks = await Promise.all([
      files,
      performCheck("Службы Osinara", () => examineServices((args) => applicationCompose(release, args))),
      ...(tls?.mode === "managed" ? [performCheck("Служба HTTPS (Traefik)", () => examineServices(tlsCompose))] : []),
      performCheck("Osinara отвечает внутри сервера", requireLocalHealth),
      performCheck("Адрес бота открывается", withAddress(async (known) =>
        requireFinding(await checkInstalledAddress(known, { readProxyLogs, requestHealth })))),
      performCheck("Telegram доставляет сообщения", withAddress(async (known) => {
        const { TELEGRAM_BOT_TOKEN: token } = await readInstalledEnvironment(["TELEGRAM_BOT_TOKEN"]);
        return requireFinding(checkTelegramDelivery(known, await readTelegramWebhook(token, telegram), now()));
      })),
      performCheck("Автоматические обновления", async () => {
        await assertUpdaterActive(run);
        return "включены";
      }),
      performCheck("Место на диске", examineDisk),
    ]);
    return {
      checks,
      ...(version.status === "fulfilled" ? version.value : {}),
      ...(model.status === "fulfilled" ? model.value : {}),
      ...(tls === null ? {} : addressFields(tls)),
    };
  };

  /** Another program with the same token could take the address away; only this brings it back. */
  const restoreDelivery = async (address: InstalledAddress): Promise<void> => {
    const { TELEGRAM_BOT_TOKEN: token, TELEGRAM_WEBHOOK_SECRET_TOKEN: secretToken } =
      await readInstalledEnvironment(["TELEGRAM_BOT_TOKEN", "TELEGRAM_WEBHOOK_SECRET_TOKEN"]);
    try {
      const webhook = await readTelegramWebhook(token, telegram);
      const outcome = await restoreTelegramWebhook(address, webhook, { ...telegram, secretToken, token });
      log.write("RESTART_WEBHOOK", { outcome });
      // Taking the bot from another server needs a decision, and only the installer asks questions.
      if (outcome === "foreign") requireFinding(checkTelegramDelivery(address, webhook, now()));
    } catch (error) {
      if (isInstallerError(error) && error.code === FOREIGN_WEBHOOK_CODE) throw error;
      throw new InstallerError(
        "OSINARA_OPERATION_WEBHOOK_FAILED",
        "Osinara перезапущена и отвечает, но её связь с Telegram проверить не удалось",
        { cause: error },
      );
    }
  };

  return {
    assertHostPrerequisites: async () => {
      assertCurrentHost();
      const environment = await unlessAbsent(() => readFile(ENV_PATH));
      if (environment !== null) redactEnvironment(log, environment);
    },
    doctor: async () => {
      let report: Awaited<ReturnType<typeof examineInstallation>> | { readonly checks: readonly Check[] };
      try {
        await requireFinishedInstallation();
        report = await examineInstallation();
      } catch (error) {
        // Without a readable installation there is nothing else to check, and further lines would mislead.
        report = { checks: [await performCheck("Установка Osinara", async () => { throw error; })] };
      }
      const healthy = report.checks.every(({ ok }) => ok);
      return { code: healthy ? "OSINARA_DOCTOR_OK" : "OSINARA_DOCTOR_PROBLEMS", ...report };
    },
    logs: async (lines) => {
      await requireInstallation();
      const release = await resolveCurrentRelease();
      const { mode } = await readInstalledAddress();
      const [application, tls] = await explained("прочитать журнал", () => Promise.all([
        applicationCompose(release, logArguments(lines)),
        mode === "managed" ? tlsCompose(logArguments(lines)) : Promise.resolve(null),
      ]));
      return {
        application: application.toString("utf8"),
        code: "OSINARA_LOGS_READY",
        // null: the proxy belongs to the operator, Osinara has no logs for it.
        tls: tls === null ? null : tls.toString("utf8"),
      };
    },
    ownerBootstrap: async () => {
      await requireFinishedInstallation();
      const { TELEGRAM_BOT_USERNAME: botUsername } = await readInstalledEnvironment(["TELEGRAM_BOT_USERNAME"]);
      const release = await resolveCurrentRelease();
      const bootstrap = parseBootstrapProcessOutput(await explained("получить ссылку владельца", () =>
        applicationCompose(release, [
          "run", "--no-deps", "--rm", "--entrypoint", "node", "agent",
          ".runtime/scripts/create-bootstrap-code.js",
        ])));
      return buildOwnerBootstrapOutput({
        botUsername,
        code: bootstrap.bootstrapCode,
        expiresAt: bootstrap.bootstrapExpiresAt,
      });
    },
    restart: async () => {
      await requireFinishedInstallation();
      // A restart in the middle of a release would bring writers back during its backup.
      return await withDeployLock(DEPLOY_LOCK_PATH, async () => {
        const release = await resolveCurrentRelease();
        const { address, metadata } = await readInstallation(release);
        const managed = address.mode === "managed";
        const startedAt = now();
        await explained("перезапустить Osinara", async () => {
          await applicationCompose(release, [
            "up", "--detach", "--force-recreate", "--no-build", "--wait", "--wait-timeout", "600",
          ]);
          if (managed) {
            await tlsCompose(["up", "--detach", "--force-recreate", "--no-build", "--wait", "--wait-timeout", "120"]);
          }
        });
        await requireLocalHealth();
        const proof = await waitForTrustedHttps({
          attemptStartedAt: startedAt,
          ca: address.ownCertificatePem,
          clock: now,
          expect: "healthy",
          hostname: address.hostname,
          onWait: (state) => log.write("RESTART_HTTPS_WAIT", state),
          readProxyLogs: managed ? readProxyLogs : null,
          requestHealth,
          sleep,
          timeoutMs: PUBLIC_RECOVERY_TIMEOUT_MS,
        });
        if (!proof.ok) throw explanationError(proof.failure);
        await restoreDelivery(address);
        return { code: "OSINARA_RESTART_OK", ...metadata };
      });
    },
    status: async () => {
      await requireFinishedInstallation();
      const { address, metadata } = await readInstallation(await resolveCurrentRelease());
      const checks = await Promise.all([
        performCheck("local", requireLocalHealth),
        performCheck("public", async () =>
          requireFinding(await checkInstalledAddress(address, { readProxyLogs, requestHealth }))),
      ]);
      const healthy = checks.every(({ ok }) => ok);
      return { code: healthy ? "OSINARA_STATUS_OK" : "OSINARA_STATUS_UNHEALTHY", healthy, ...metadata };
    },
  };
}
