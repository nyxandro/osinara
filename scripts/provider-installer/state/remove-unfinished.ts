/**
 * "Start over": removes an installation that was never finished.
 *
 * Exports:
 * - `removeUnfinishedInstallation`: proves nobody uses the installation, then removes it completely.
 * - `removeLeftoverFiles`: files of an attempt that never started anything in Docker.
 *
 * Key constructs:
 * - Every proof comes before the first change. Any doubt is a refusal: the person's memory and
 *   workspace live in the volumes this module deletes.
 * - The removal marker, then Docker, then `/opt/osinara` by one rename. The state file goes with that
 *   rename, after everything it describes, so a cut short removal is recognised by the next run and
 *   repeated from the start; every step skips what is already gone.
 * - The caller holds the installation lock, and the deploy lock once the update timer may exist.
 */
import type { HostCommandRunner, InstallLog } from "../contracts.js";
import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError } from "../errors.js";
import { BACKUPS_DIR, REMOVAL_MARKER_PATH } from "../host-layout.js";
import { telegramWebhookUrl } from "../telegram-webhook.js";
import { removeUpdater } from "../updater-installation.js";
import { classifyInstallation } from "./classify-installation.js";
import {
  APPLICATION_NETWORKS,
  APPLICATION_PROJECT,
  APPLICATION_VOLUMES,
  CERTIFICATE_VOLUME,
  collectDockerResources,
  EDGE_NETWORK,
  listContainerNames,
  listProjectContainers,
  POSTGRES_VOLUME,
  runDocker,
  TLS_PROJECT,
  type VolumeFact,
} from "./docker-resources.js";
import {
  explainFailure,
  moveTree,
  pathOn,
  removePath,
  replaceFile,
  requireOwnDirectory,
  type InstallationHost,
} from "./durable-files.js";
import { collectInstallationFacts, type InstallationFacts } from "./installation-facts.js";
import type { InstallationState } from "./installation-state.js";
import type { OwnerPresence } from "./owner-presence.js";

const MARKER_MODE = 0o600;
const SECOND_MS = 1_000;
const AGENT_SERVICE = "agent";

export interface InstallationWebhook {
  /** The address Telegram delivers to now, "" when none; null when Telegram rejects the bot token. */
  readonly currentUrl: () => Promise<string | null>;
  readonly remove: () => Promise<void>;
}

export interface RemoveUnfinishedInput {
  /** Asks the database, starting only `postgres` when it is down; see `readOwnerPresence`. */
  readonly findOwner: () => Promise<OwnerPresence>;
  readonly host: InstallationHost;
  /** True when the next installation keeps the address: Let's Encrypt limits new certificates. */
  readonly keepCertificates: boolean;
  readonly log: InstallLog;
  readonly run: HostCommandRunner;
  readonly webhook: InstallationWebhook;
}

export interface RemovalResult {
  /** Docker volumes and networks left on purpose. */
  readonly kept: readonly string[];
}

function refusal(code: string, message: string, hint: string, cause?: unknown): InstallerError {
  return new InstallerError(
    code,
    `${message}. Программа ничего не удалила`,
    { ...(cause === undefined ? {} : { cause: technicalCause(cause) }), hint },
  );
}

/** Docker keeps whole seconds, the state file milliseconds. */
function belongsTo(volume: VolumeFact, project: string, state: InstallationState): boolean {
  const startedAt = Math.floor(Date.parse(state.startedAt) / SECOND_MS) * SECOND_MS;
  return volume.project === project && volume.createdAt.getTime() >= startedAt;
}

/** Proofs that need nothing but the collected facts. */
function requireUnusedInstallation(facts: InstallationFacts, host: InstallationHost): InstallationState {
  const state = facts.tree?.state ?? null;
  if (facts.tree === null || state === null) {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_UNRECORDED",
      "На сервере нет записи о незаконченной установке, поэтому удалять нечего",
      "Повторите ту же команду: программа заново проверит, что стоит на сервере",
    );
  }
  if (state.phase === "done") {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_FINISHED",
      "Эта установка Osinara закончена, программа установки её не удаляет",
      "Состояние покажет команда osinara status",
    );
  }
  if (facts.tree.hasBackups) {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_BACKUPS",
      `В папке ${pathOn(host, BACKUPS_DIR)} есть копии данных: значит, Osinara здесь уже работала и обновлялась`,
      "Состояние покажет команда osinara status",
    );
  }
  if (facts.owner.kind === "exists") throw ownerExists();
  if (facts.docker.sandboxContainers.length > 0) {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_IN_USE",
      "Помощник уже выполнял задания: на сервере есть его рабочие контейнеры",
      "Состояние покажет команда osinara status",
    );
  }
  if (facts.tree.foreignPaths.length > 0) {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_FOREIGN_FILES",
      `В папке Osinara лежат файлы, которые создал кто-то другой: ${facts.tree.foreignPaths.join(", ")}`,
      "Если они нужны, перенесите их в другое место, если нет — удалите. Затем повторите ту же команду",
    );
  }
  const foreignVolumes = facts.docker.volumes
    .filter(({ name }) => APPLICATION_VOLUMES.includes(name))
    .filter((volume) => !belongsTo(volume, APPLICATION_PROJECT, state))
    .map(({ name }) => name);
  if (foreignVolumes.length > 0) {
    throw refusal(
      "OSINARA_INSTALL_REMOVAL_FOREIGN_VOLUMES",
      `В Docker есть данные, созданные раньше этой установки: ${foreignVolumes.join(", ")}`,
      "Это могут быть данные прежней Osinara. Если они точно не нужны, удалите их командой docker volume rm с этими именами и повторите ту же команду",
    );
  }
  return state;
}

function ownerExists(): InstallerError {
  return refusal(
    "OSINARA_INSTALL_REMOVAL_OWNER_EXISTS",
    "У этого помощника уже есть владелец, а вместе с ним и переписка",
    "Выберите продолжение установки: она закончит оставшиеся шаги и ничего не удалит",
  );
}

/**
 * The proof made before the first change stays true once the assistant itself is gone: without it
 * nobody can become the owner. So a repeated removal does not need a database it has half removed.
 */
function isOwnerProofNeeded(facts: InstallationFacts): boolean {
  if (!facts.docker.volumes.some(({ name }) => name === POSTGRES_VOLUME)) return false;
  return facts.tree?.removal === null
    || facts.docker.applicationContainers.some(({ service }) => service === AGENT_SERVICE);
}

/** Returns whether Telegram still delivers messages to this installation. */
async function requireNoOwner(
  input: RemoveUnfinishedInput,
  facts: InstallationFacts,
  state: InstallationState,
): Promise<boolean> {
  const owner: OwnerPresence = isOwnerProofNeeded(facts) ? await input.findOwner() : { kind: "absent" };
  if (owner.kind === "exists") throw ownerExists();
  const attempted = state.webhookAttemptedAt !== null;
  if (!attempted && owner.kind === "absent") return false;
  const isOurs = await input.webhook.currentUrl() === telegramWebhookUrl(state.hostname);
  if (owner.kind === "unknown") {
    input.log.write("OSINARA_INSTALL_REMOVAL_OWNER_UNKNOWN", { attempted, cause: owner.cause, isOurs });
    // The owner is made by a message in Telegram: no webhook has ever existed, so there is no owner.
    if (attempted || isOurs) {
      throw refusal(
        "OSINARA_INSTALL_REMOVAL_OWNER_UNKNOWN",
        "База данных не отвечает, и программа не может убедиться, что у помощника ещё нет владельца",
        "Выберите продолжение установки: она снова запустит базу. Если и это не поможет, начните на чистом сервере",
        owner.cause,
      );
    }
  }
  return isOurs;
}

async function removeContainers(run: HostCommandRunner, project: string): Promise<void> {
  const containers = await listProjectContainers(run, project);
  if (containers.length === 0) return;
  const ids = containers.map(({ id }) => id);
  // A clean stop first: Traefik writes the certificates that may be kept.
  await runDocker(run, ["stop", ...ids]);
  await runDocker(run, ["rm", "--force", "--volumes", ...ids]);
}

async function removeVolumes(input: RemoveUnfinishedInput, state: InstallationState): Promise<string[]> {
  const kept: string[] = [];
  for (const volume of (await collectDockerResources(input.run)).volumes) {
    // Older certificates came from an earlier attempt and are never in the way of a new one.
    const keep = volume.name === CERTIFICATE_VOLUME
      && (input.keepCertificates || !belongsTo(volume, TLS_PROJECT, state));
    if (keep) kept.push(volume.name);
    else await runDocker(input.run, ["volume", "rm", volume.name]);
  }
  return kept;
}

async function removeNetworks(run: HostCommandRunner): Promise<string[]> {
  const kept: string[] = [];
  const { networks } = await collectDockerResources(run);
  for (const { name, project } of networks) {
    if (project !== APPLICATION_PROJECT || !APPLICATION_NETWORKS.includes(name)) continue;
    // Our containers are gone, so whoever is still attached is the person's own proxy.
    if (name === EDGE_NETWORK && (await listContainerNames(run, `network=${name}`)).length > 0) {
      kept.push(name);
      continue;
    }
    await runDocker(run, ["network", "rm", name]);
  }
  return kept;
}

async function discardTree(host: InstallationHost): Promise<void> {
  const { baseDir, discardedDir } = host.paths;
  await removePath(host, discardedDir);
  await requireOwnDirectory(host, baseDir);
  await moveTree(host, baseDir, discardedDir);
  await removePath(host, discardedDir);
}

/** Reads the state from the disk itself: it is the record the proofs rest on. */
export async function removeUnfinishedInstallation(input: RemoveUnfinishedInput): Promise<RemovalResult> {
  const { host, log, run } = input;
  const facts = await collectInstallationFacts({ host, run });
  const state = requireUnusedInstallation(facts, host);
  await requireOwnDirectory(host, host.paths.baseDir);
  const isWebhookOurs = await requireNoOwner(input, facts, state);

  log.write("OSINARA_INSTALL_REMOVAL_STARTED", { installId: state.installId, phase: state.phase });
  try {
    await replaceFile(
      host,
      pathOn(host, REMOVAL_MARKER_PATH),
      Buffer.from(`${JSON.stringify({ keepCertificates: input.keepCertificates })}\n`, "utf8"),
      MARKER_MODE,
    );
    await removeUpdater(host, run);
    if (isWebhookOurs) await input.webhook.remove();
    await removeContainers(run, TLS_PROJECT);
    await removeContainers(run, APPLICATION_PROJECT);
    const kept = [...await removeVolumes(input, state), ...await removeNetworks(run)];
    await discardTree(host);
    log.write("OSINARA_INSTALL_REMOVAL_FINISHED", { installId: state.installId, kept });
    return { kept };
  } catch (error) {
    throw explainFailure(
      "OSINARA_INSTALL_REMOVAL_INTERRUPTED", "Незаконченную установку удалось убрать не полностью", error,
    );
  }
}

/**
 * Decides by itself, from fresh facts, that nothing was ever started: there is nothing to ask about.
 * Any other classification is a refusal.
 */
export async function removeLeftoverFiles(input: {
  readonly host: InstallationHost;
  readonly log: InstallLog;
  readonly run: HostCommandRunner;
}): Promise<void> {
  const { host, log, run } = input;
  const facts = await collectInstallationFacts({ host, run });
  const classification = classifyInstallation(facts);
  const isLeftover = classification.kind === "abandoned-files";
  if (!isLeftover) {
    throw refusal(
      "OSINARA_INSTALL_LEFTOVERS_IN_USE",
      `Файлы в ${host.paths.baseDir} нужны установленной Osinara`,
      "Повторите ту же команду: программа заново проверит, что стоит на сервере",
    );
  }
  log.write("OSINARA_INSTALL_LEFTOVERS_STARTED", { classification, leftovers: facts.leftoverDirectories });
  try {
    if (facts.units.length > 0) await removeUpdater(host, run);
    if (facts.tree !== null) await discardTree(host);
    for (const path of facts.leftoverDirectories) await removePath(host, path);
  } catch (error) {
    throw explainFailure(
      "OSINARA_INSTALL_REMOVAL_INTERRUPTED", "Файлы прошлой попытки установки удалось убрать не полностью", error,
    );
  }
}
