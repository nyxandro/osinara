/**
 * What every part of the installation is given instead of importing it.
 *
 * Exports:
 * - `InstallContext`: the screen, the server, the network and the release of one program run.
 * - `cancelled`: the error of a stopped program; the same command continues later.
 * - `stopForNow`: the person chose to stop after a failure that is already on the screen.
 * - `withoutSavedAnswers`: the same error before anything was written, when nothing can be continued.
 */
import type { DomainResolver } from "../address/domain-resolver.js";
import type {
  GetTelegramMe,
  HostCommandRunner,
  InstallerOutput,
  InstallLog,
  ProgressReporter,
  PromptAdapter,
  PublicIpv4Source,
  ValidateGroq,
} from "../contracts.js";
import type { SetupHost } from "../docker-setup/setup-host.js";
import { CANCELLED_CODE, InstallerError, isCancellation } from "../errors.js";
import type { DockerEngineClient } from "../images/engine-client.js";
import type { ModelSetupDependencies } from "../model-setup.js";
import type { TelegramTransport } from "../network-adapters.js";
import type { HostFacts } from "../preflight/host-facts.js";
import type { InstallationHost } from "../state/durable-files.js";
import type { RequestPublicHealth } from "../address/https-proof.js";
import type { ReleaseBundle } from "./release-files.js";

export interface InstallContext extends Pick<ModelSetupDependencies, "checkKey" | "listModels" | "validateModel"> {
  readonly bundle: ReleaseBundle;
  readonly collectFacts: (dockerDataRoot: string | undefined) => Promise<HostFacts>;
  readonly domainResolver: DomainResolver;
  readonly engine: DockerEngineClient;
  readonly fetch: typeof fetch;
  readonly generateSecret: () => string;
  readonly getTelegramMe: GetTelegramMe;
  readonly host: InstallationHost;
  readonly log: InstallLog;
  readonly monotonicClock: () => number;
  readonly newInstallId: () => string;
  readonly now: () => Date;
  readonly output: InstallerOutput;
  readonly progress: ProgressReporter;
  readonly prompts: PromptAdapter;
  readonly publicIpv4Sources: readonly PublicIpv4Source[];
  readonly requestHealth: RequestPublicHealth;
  /** Already bound to `signal`: a stopped program stops its commands too. */
  readonly run: HostCommandRunner;
  readonly setupHost: SetupHost;
  readonly signal: AbortSignal;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly telegram: TelegramTransport;
  readonly validateGroq: ValidateGroq;
}

const CONTINUE_HINT = "Повторите ту же команду, когда будете готовы: установка продолжится с места остановки";

export function cancelled(): InstallerError {
  return new InstallerError(CANCELLED_CODE, "Установка остановлена", { hint: CONTINUE_HINT });
}

export function stopForNow(): InstallerError {
  return new InstallerError(CANCELLED_CODE, "Установка пока не закончена", { hint: CONTINUE_HINT });
}

/** Promising "I will continue from here" before the answers are on the disk would be untrue. */
export function withoutSavedAnswers(error: unknown): unknown {
  if (!isCancellation(error)) return error;
  return new InstallerError(CANCELLED_CODE, "Установка Osinara не начата", {
    cause: error.cause,
    hint: "Ответы не сохранены: при следующем запуске вопросы будут заданы заново. Токен бота можно ещё раз взять у @BotFather командой /token",
  });
}
