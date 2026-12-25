#!/usr/bin/env node
/**
 * Osinara release CLI executable.
 *
 * Constructs:
 * - Follows the release installed on this server before any command that works with it.
 * - Wires `install` and `config` to the terminal, the network and the root-owned host.
 * - Turns Ctrl+C, a stop request and a lost SSH session into one orderly end of the installation.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { setDefaultAutoSelectFamilyAttemptTimeout } from "node:net";

import { applyModelConfiguration } from "../model-config/controller.js";
import { ModelConfigError } from "../model-config/errors.js";
import { createDomainResolver } from "./address/domain-resolver.js";
import { requestPublicHealth } from "./address/https-proof.js";
import { CLI_COMMANDS, runCli, type CliOperation } from "./cli.js";
import { runInteractiveConfigCommand } from "./config-command.js";
import type { HostCommandRunner, InstallLog } from "./contracts.js";
import { createSetupHost } from "./docker-setup/setup-host.js";
import { InstallerError, isCancellation } from "./errors.js";
import { validateGroqVoiceCredential } from "./groq-validation.js";
import { DEPLOY_LOCK_PATH } from "./host-layout.js";
import { createDockerEngineClient, DOCKER_SOCKET_PATH } from "./images/engine-client.js";
import { monotonicClock, sleepFor } from "./images/timing.js";
import { cancelled } from "./install/context.js";
import { openReleaseBundle } from "./install/release-files.js";
import { withDeployLock } from "./installation-lock.js";
import { createInstallLog, INSTALL_LOG_PATH } from "./install-log.js";
import { runInstaller } from "./installer.js";
import { createPublicIpv4Sources, createTelegramGetMe, defaultTelegramTransport } from "./network-adapters.js";
import { createOperationalCommands } from "./operational-commands.js";
import { collectHostFacts, createHostFactsDeps } from "./preflight/host-facts.js";
import { runHostCommand } from "./process-runner.js";
import { createInstalledModelConfigDependencies } from "./production-model-config.js";
import {
  assertCurrentHost, createProductionOperationalCommands, requireFinishedInstallation,
} from "./production-operational-commands.js";
import { createProviderAdapters } from "./provider-adapters.js";
import { createReleaseAssetsResolver } from "./release-assets.js";
import { createSelfUpdate } from "./self-update.js";
import { PRODUCTION_HOST } from "./state/durable-files.js";
import { createProgressReporter, createTerminalOutput } from "./terminal-output.js";
import { createTerminalPrompts } from "./terminal-prompts.js";

const PROVIDER_CATALOG_TIMEOUT_MS = 20_000;
/** Models that think before answering need more than half a minute for two steps. */
const PROVIDER_SMOKE_TIMEOUT_MS = 90_000;
const RELEASE_DOWNLOAD_TIMEOUT_MS = 120_000;
/** Node gives each address of a host 250 ms, which a slow line does not always meet. */
const CONNECTION_ATTEMPT_TIMEOUT_MS = 3_000;
const STOP_SIGNALS = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
declare const OSINARA_INSTALL_ARCHIVE_SHA256: string;
declare const OSINARA_INSTALL_RELEASE_VERSION: string;

function requireNoArguments(command: string, args: readonly string[]): void {
  if (args.length === 0) return;
  throw new InstallerError("OSINARA_CLI_ARGUMENT_INVALID", `Команда ${command} не принимает дополнительных слов`, {
    hint: `Выполните просто: osinara ${command}`,
  });
}

/** Every request of a stopped program ends at once; its own time limit still applies. */
function stoppableFetch(signal: AbortSignal): typeof globalThis.fetch {
  return (input, init) => globalThis.fetch(input, {
    ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
  });
}

/** Whatever a check says after the person has stopped the program, the stop is what happened. */
function stoppable<Args extends readonly unknown[], T>(
  signal: AbortSignal, check: (...args: Args) => Promise<T>,
): (...args: Args) => Promise<T> {
  return async (...args) => {
    try {
      return await check(...args);
    } catch (error) {
      throw signal.aborted ? signal.reason : error;
    }
  };
}

/** The screen, the questions and the provider checks shared by `install` and `config`. */
function createConversation(log: InstallLog, controller: AbortController) {
  const { signal } = controller;
  const fetch = stoppableFetch(signal);
  const providers = createProviderAdapters({
    catalogTimeoutMs: PROVIDER_CATALOG_TIMEOUT_MS, fetch, log, smokeTimeoutMs: PROVIDER_SMOKE_TIMEOUT_MS,
  });
  return {
    checkKey: stoppable(signal, providers.checkKey),
    fetch,
    listModels: stoppable(signal, providers.listModels),
    log,
    output: createTerminalOutput({ log, stream: process.stdout }),
    progress: createProgressReporter({ log, stream: process.stdout }),
    prompts: createTerminalPrompts(process.stdin, process.stdout, { log }),
    validateGroq: stoppable(signal, (apiKey: string) => validateGroqVoiceCredential({
      apiKey, fetch, timeoutMs: PROVIDER_CATALOG_TIMEOUT_MS,
    })),
    validateModel: stoppable(signal, providers.validateModel),
  };
}

/**
 * Runs a conversation so that Ctrl+C, a stop request and a lost SSH session end it the same way. Requests
 * still on their way are dropped in any case: they would keep the finished program in the terminal.
 */
async function converse<T>(
  log: InstallLog,
  talk: (conversation: ReturnType<typeof createConversation>, signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const { signal } = controller;
  const conversation = createConversation(log, controller);
  const stop = (name: NodeJS.Signals): void => {
    log.write("STOP_SIGNAL", { signal: name });
    controller.abort(cancelled());
    // A question that is open right now ends too.
    conversation.prompts.close();
  };
  for (const name of STOP_SIGNALS) process.on(name, stop);
  try {
    return await talk(conversation, signal);
  } catch (error) {
    // A request cut off by the stop reports a broken network; the person stopped it themselves.
    throw signal.aborted && !isCancellation(error) ? signal.reason : error;
  } finally {
    controller.abort(cancelled());
    conversation.prompts.close();
    for (const name of STOP_SIGNALS) process.off(name, stop);
  }
}

function createInstallCommand(log: InstallLog): CliOperation {
  return async (args) => {
    requireNoArguments("install", args);
    await converse(log, async (conversation, signal) => {
      const { fetch, output, progress } = conversation;
      const run: HostCommandRunner = (input) => runHostCommand({ signal, ...input });
      const resolveReleaseAssets = createReleaseAssetsResolver({
        archiveSha256: OSINARA_INSTALL_ARCHIVE_SHA256,
        fetch,
        timeoutMs: RELEASE_DOWNLOAD_TIMEOUT_MS,
        version: OSINARA_INSTALL_RELEASE_VERSION,
      });
      output.heading(`Установка Osinara ${OSINARA_INSTALL_RELEASE_VERSION}`);
      const bundle = await progress.step("Скачиваю описание версии", async () =>
        await openReleaseBundle(await resolveReleaseAssets()));
      await runInstaller({
        ...conversation,
        bundle,
        collectFacts: (dockerDataRoot) => collectHostFacts(createHostFactsDeps(run), dockerDataRoot),
        domainResolver: createDomainResolver(),
        engine: createDockerEngineClient({ socketPath: DOCKER_SOCKET_PATH }),
        // 32 random bytes in base64url, the form the API key encryption accepts as the key itself.
        generateSecret: () => randomBytes(32).toString("base64url"),
        getTelegramMe: createTelegramGetMe(fetch),
        host: PRODUCTION_HOST,
        monotonicClock,
        newInstallId: randomUUID,
        now: () => new Date(),
        publicIpv4Sources: createPublicIpv4Sources(fetch),
        requestHealth: requestPublicHealth,
        run,
        setupHost: createSetupHost(),
        signal,
        sleep: (milliseconds) => sleepFor(milliseconds, signal),
        telegram: { ...defaultTelegramTransport(), fetch },
      });
    });
    return undefined;
  };
}

function createConfigCommand(log: InstallLog): CliOperation {
  return async (args) => {
    requireNoArguments("config", args);
    // Before the first question: the answers could not be saved without them.
    assertCurrentHost();
    await requireFinishedInstallation();
    return await converse(log, async (conversation) => await runInteractiveConfigCommand({
      ...conversation,
      apply: async (input) => {
        try {
          // The swap restarts the agent; during a release that would race the controller's backup.
          return await withDeployLock(
            DEPLOY_LOCK_PATH,
            () => applyModelConfiguration(createInstalledModelConfigDependencies(), input),
          );
        } catch (error) {
          if (error instanceof ModelConfigError) {
            throw new InstallerError(error.code, error.message.slice(error.code.length + 2), { cause: error.cause });
          }
          throw error;
        }
      },
    }));
  };
}

/** Kept free of top-level await: the release executable runs this file as CommonJS. */
async function main(): Promise<void> {
  setDefaultAutoSelectFamilyAttemptTimeout(CONNECTION_ATTEMPT_TIMEOUT_MS);
  // After a lost SSH session every write to the screen fails; the installation still ends in order.
  for (const stream of [process.stdout, process.stderr]) stream.on("error", () => undefined);
  const argv = process.argv.slice(2);
  const log = createInstallLog({ path: INSTALL_LOG_PATH });

  // On stderr, so that `--json` on stdout stays clean.
  const update = await createSelfUpdate({
    argv,
    embeddedVersion: OSINARA_INSTALL_RELEASE_VERSION,
    fetch: globalThis.fetch,
    log,
    output: createTerminalOutput({ log, stream: process.stderr }),
    progress: createProgressReporter({ log, stream: process.stderr }),
  })();
  if (update.kind === "handed-over") {
    process.exitCode = update.exitCode;
    return;
  }

  const operationalCommands = createOperationalCommands(createProductionOperationalCommands({ log }));
  process.exitCode = await runCli(argv, {
    log,
    operations: Object.fromEntries(CLI_COMMANDS.map((command) => {
      if (command === "install") return [command, createInstallCommand(log)];
      if (command === "config") return [command, createConfigCommand(log)];
      return [command, operationalCommands[command]];
    })),
    writeError: (message) => process.stderr.write(`${message}\n`),
    writeOutput: (message) => process.stdout.write(`${message}\n`),
  });
}

void main();
