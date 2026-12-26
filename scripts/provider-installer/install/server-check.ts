/**
 * Makes the server ready before the first question, or says everything that prevents it at once.
 *
 * Exports:
 * - `prepareServer`: facts, network and Docker; installs Docker and missing programs with consent.
 * - `readPorts`: who holds the ports now, without Osinara's own containers.
 */
import type { StepHandle } from "../contracts.js";
import { describeUnsuitableDocker } from "../docker-setup/docker-findings.js";
import { installDockerPackages, installHostPackages, MANUAL_DOCKER_COMMAND, startDocker } from "../docker-setup/docker-install.js";
import { inspectDocker, type DockerStatus } from "../docker-setup/docker-status.js";
import { packagesForCommands } from "../docker-setup/host-packages.js";
import { aptTarget } from "../docker-setup/supported-distros.js";
import { InstallerError } from "../errors.js";
import { evaluateHost, gigabytes, type HostFinding } from "../preflight/host-checks.js";
import type { HostFacts } from "../preflight/host-facts.js";
import { describeEdgePortConflict, describePorts, type PortReport } from "../preflight/host-ports.js";
import { probeNetwork } from "../preflight/network-probes.js";
import { APPLICATION_PROJECT, listProjectContainers, runDocker, TLS_PROJECT } from "../state/docker-resources.js";
import { cancelled, type InstallContext } from "./context.js";
import { EDGE_SERVICE } from "./docker-stack.js";

const OWN_IMAGE = "ghcr.io/nyxandro/osinara-app";
const NETWORK_TIMEOUT_MS = 8_000;
const REPEAT_HINT = "Исправьте это и повторите ту же команду: на вопросы отвечать ещё не пришлось, поэтому ничего не потеряно";

interface Examination {
  readonly docker: DockerStatus;
  readonly facts: HostFacts;
  readonly findings: readonly HostFinding[];
}

async function examine(context: InstallContext, attempt: "continued" | "first"): Promise<Examination> {
  const { collectFacts, fetch, log, now, run, setupHost } = context;
  const docker = await inspectDocker({ host: setupHost, run });
  const [facts, network] = await Promise.all([
    collectFacts(docker.kind === "ready" ? docker.dataRoot : undefined),
    probeNetwork({ fetch, now, timeoutMs: NETWORK_TIMEOUT_MS }),
  ]);
  log.write("SERVER_FACTS", { docker, facts, probes: network.probes });
  // Images of an earlier attempt already take the room this one asks for, "start over" keeps them too.
  const spaceTaken = attempt === "continued" || (docker.kind === "ready" && await hasOwnImages(run));
  const edgeConflict = describeEdgePortConflict(await withoutOwnContainers(context, docker, facts));
  return {
    docker,
    facts,
    findings: [
      ...evaluateHost(facts, spaceTaken ? "continued" : "first"),
      ...(docker.kind === "unsuitable" ? [describeUnsuitableDocker(docker)] : []),
      ...(edgeConflict === null ? [] : [edgeConflict]),
      ...network.findings,
    ],
  };
}

async function hasOwnImages(run: InstallContext["run"]): Promise<boolean> {
  return (await runDocker(run, ["image", "ls", "--quiet", OWN_IMAGE])).trim() !== "";
}

/** On a repeated run the ports may be held by what the previous one has already started. */
async function withoutOwnContainers(
  { run }: Pick<InstallContext, "run">, docker: DockerStatus, facts: HostFacts,
): Promise<PortReport> {
  const report = describePorts(facts.portListeners);
  if (docker.kind !== "ready") return report;
  const free = (port: number) => ({ explanation: null, owners: [], port });
  const isRunning = async (project: string, service?: string): Promise<boolean> =>
    (await listProjectContainers(run, project))
      .some((container) => container.state === "running" && (service === undefined || container.service === service));
  const [edgeIsOurs, proxyIsOurs] = await Promise.all([isRunning(APPLICATION_PROJECT, EDGE_SERVICE), isRunning(TLS_PROJECT)]);
  return {
    edge: edgeIsOurs ? free(report.edge.port) : report.edge,
    http: proxyIsOurs ? free(report.http.port) : report.http,
    https: proxyIsOurs ? free(report.https.port) : report.https,
  };
}

export async function readPorts(context: InstallContext): Promise<PortReport> {
  const docker = await inspectDocker({ host: context.setupHost, run: context.run });
  return await withoutOwnContainers(context, docker, await context.collectFacts(undefined));
}

function describeServer({ memoryBytes, imageDisk, os }: HostFacts): string {
  return `${os?.prettyName ?? "Linux"}, память ${gigabytes(memoryBytes)}, свободно на диске ${gigabytes(imageDisk.freeBytes)}`;
}

/** Everything that stops the installation is shown together: people fix a server in one visit. */
function refuseUnready(context: InstallContext, blocks: readonly HostFinding[]): void {
  if (blocks.length === 0) return;
  for (const { code, hint, message } of blocks) context.output.failure(new InstallerError(code, message, { hint }));
  throw new InstallerError("OSINARA_HOST_NOT_READY", "Этот сервер пока не готов для Osinara", { hint: REPEAT_HINT });
}

async function confirmRisks(
  { output, prompts }: InstallContext, findings: readonly HostFinding[], attempt: "continued" | "first",
): Promise<void> {
  for (const { hint, message, severity } of findings) {
    if (severity === "notice") output.warning(`${message}. ${hint}`);
  }
  // A continued installation was allowed to begin on this very server.
  if (attempt === "continued") return;
  // Missing programs have a question of their own, together with Docker.
  const risks = findings.filter(({ missingCommands, severity }) => severity === "confirm" && missingCommands === undefined);
  if (risks.length === 0) return;
  for (const { hint, message } of risks) output.warning(`${message}. ${hint}`);
  if (!await prompts.confirm("Продолжить, несмотря на это?", { defaultAnswer: false })) throw cancelled();
}

async function installMissing(context: InstallContext, { docker, facts, findings }: Examination): Promise<DockerStatus> {
  const { fetch, log, output, progress, prompts, run, setupHost: host } = context;
  const commands = findings.flatMap(({ missingCommands }) => missingCommands ?? []);
  const packages = packagesForCommands(commands);

  if (docker.kind === "absent") {
    if (aptTarget(facts.os) === null) {
      throw new InstallerError("OSINARA_DOCKER_MISSING", "На сервере нет Docker — программы, внутри которой работает Osinara", {
        hint: `Сама установка умеет ставить его только на Ubuntu и Debian. Выполните ${MANUAL_DOCKER_COMMAND} и повторите команду установки`,
      });
    }
    output.info("На сервере нет Docker — программы, внутри которой работает Osinara.");
    if (!await prompts.confirm("Поставить Docker из официального источника?", { defaultAnswer: true })) throw cancelled();
    const result = await progress.step("Ставлю Docker", (step: StepHandle) =>
      installDockerPackages({ extraPackages: packages, fetch, host, log, osRelease: facts.os, run, step }));
    if (result.kind === "unsupported-system") throw new Error("the system was supported a moment ago");
    if (result.source === "yandex-mirror") {
      output.info("Сервер Docker не отвечал, поэтому пакеты взяты с зеркала Яндекса. Их подпись проверена: это те же пакеты Docker.");
    }
    return result.docker;
  }
  if (packages.length > 0) {
    output.info(`Для обновлений Osinara не хватает программ: ${commands.join(", ")}.`);
    if (!await prompts.confirm("Поставить их?", { defaultAnswer: true })) throw cancelled();
    await progress.step("Ставлю недостающие программы", (step) => installHostPackages({ host, log, packages, run, step }));
  }
  if (docker.kind === "stopped") {
    log.write("DOCKER_STOPPED", { cause: docker.cause });
    output.info("Docker на сервере есть, но не запущен.");
    if (!await prompts.confirm("Запустить его?", { defaultAnswer: true })) throw cancelled();
    return await progress.step("Запускаю Docker", (step) => startDocker({ host, log, run, step }));
  }
  return docker;
}

export async function prepareServer(context: InstallContext, attempt: "continued" | "first"): Promise<void> {
  const { output, progress } = context;
  output.heading("Проверка сервера");
  const examination = await progress.step("Проверяю сервер и доступ в интернет", () => examine(context, attempt));
  output.info(describeServer(examination.facts));
  refuseUnready(context, examination.findings.filter(({ severity }) => severity === "block"));
  await confirmRisks(context, examination.findings, attempt);

  const docker = await installMissing(context, examination);
  if (docker.kind === "unsuitable") refuseUnready(context, [describeUnsuitableDocker(docker)]);
  if (docker.kind !== "ready") {
    throw new InstallerError("OSINARA_DOCKER_NOT_RUNNING", "Docker установлен, но не запускается", {
      cause: docker.kind === "stopped" ? docker.cause : undefined,
      hint: "Посмотрите причину командой journalctl -u docker -n 50. Чаще всего помогает перезагрузить сервер и повторить ту же команду",
    });
  }
  output.success(`Сервер готов, Docker ${docker.engineVersion}`);
}
