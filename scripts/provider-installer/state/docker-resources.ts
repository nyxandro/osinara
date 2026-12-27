/**
 * What Osinara keeps in Docker, by the exact names of the released Compose files.
 *
 * Exports:
 * - Project, volume and network names.
 * - `DockerResources` / `NO_DOCKER_RESOURCES` / `collectDockerResources`: what is there now.
 * - `listProjectContainers`, `listContainerNames`: containers of one project, or by any filter.
 * - `runDocker`: one bounded Docker command; `unexpectedAnswer`: its output makes no sense.
 */
import { z } from "zod";

import type { HostCommandRunner } from "../contracts.js";
import { InstallerError } from "../errors.js";

export const APPLICATION_PROJECT = "osinara-production";
export const TLS_PROJECT = "osinara-tls";
export const EDGE_NETWORK = "osinara-production-edge-frontend";
export const POSTGRES_VOLUME = "osinara-production-postgres-data";
/** HTTPS certificates. Outlives a start over: Let's Encrypt gives a server only a few per week. */
export const CERTIFICATE_VOLUME = "osinara-tls-traefik-data";
export const APPLICATION_VOLUMES: readonly string[] = [
  POSTGRES_VOLUME,
  "osinara-production-memory-embedding-model-e5",
  "osinara-production-google-workspace-credentials",
  "osinara-production-network-access",
  "osinara-production-tool-environments",
  "osinara-production-workspace-data",
];
export const APPLICATION_NETWORKS: readonly string[] = [
  "osinara-production-app-network",
  "osinara-production-sandbox-control",
  "osinara-production-sandbox-egress",
  EDGE_NETWORK,
];

const PROJECT_LABEL = "com.docker.compose.project";
const SERVICE_LABEL = "com.docker.compose.service";
/** Containers the running assistant makes for its tools; they exist only when somebody uses it. */
const SANDBOX_FILTER = `label=dev.osinara.sandbox.project=${APPLICATION_PROJECT}`;
const COMMAND_TIMEOUT_MS = 2 * 60 * 1_000;

export interface ContainerFact {
  readonly id: string;
  readonly name: string;
  readonly service: string;
  /** Docker's own word: running, exited, created, restarting, paused, dead. */
  readonly state: string;
}

export interface VolumeFact {
  readonly createdAt: Date;
  readonly name: string;
  /** Null when Compose did not create it. */
  readonly project: string | null;
}

export interface NetworkFact {
  readonly name: string;
  readonly project: string | null;
}

export interface DockerResources {
  readonly applicationContainers: readonly ContainerFact[];
  readonly networks: readonly NetworkFact[];
  readonly sandboxContainers: readonly string[];
  readonly tlsContainers: readonly ContainerFact[];
  readonly volumes: readonly VolumeFact[];
}

export const NO_DOCKER_RESOURCES: DockerResources = Object.freeze({
  applicationContainers: [],
  networks: [],
  sandboxContainers: [],
  tlsContainers: [],
  volumes: [],
});

const labelsSchema = z.record(z.string(), z.string()).nullable();
const volumesSchema = z.array(z.object({
  CreatedAt: z.iso.datetime({ offset: true }),
  Labels: labelsSchema,
  Name: z.string(),
}));
const networksSchema = z.array(z.object({ Labels: labelsSchema, Name: z.string() }));

export async function runDocker(run: HostCommandRunner, args: readonly string[]): Promise<string> {
  return (await run({ args, command: "docker", timeoutMs: COMMAND_TIMEOUT_MS })).toString("utf8");
}

function outputLines(output: string): string[] {
  return output.split("\n").map((line) => line.trim()).filter((line) => line !== "");
}

export function unexpectedAnswer(cause: unknown): InstallerError {
  return new InstallerError(
    "OSINARA_INSTALL_DOCKER_ANSWER_INVALID",
    "Docker ответил не так, как ожидает программа, и она не может понять, что уже стоит на сервере",
    { cause, hint: "Проверьте, что команда docker ps -a выполняется без ошибок, и повторите ту же команду" },
  );
}

export async function listProjectContainers(
  run: HostCommandRunner,
  project: string,
): Promise<ContainerFact[]> {
  const output = await runDocker(run, [
    "ps", "--all", "--no-trunc", "--filter", `label=${PROJECT_LABEL}=${project}`,
    "--format", `{{.ID}}|{{.Names}}|{{.State}}|{{.Label "${SERVICE_LABEL}"}}`,
  ]);
  return outputLines(output).map((line) => {
    const [id, name, state, service] = line.split("|");
    if (!id || !name || !state || service === undefined) {
      throw unexpectedAnswer(new Error(`unexpected docker ps line: ${line}`));
    }
    return { id, name, service, state };
  });
}

export async function listContainerNames(run: HostCommandRunner, filter: string): Promise<string[]> {
  return outputLines(await runDocker(run, ["ps", "--all", "--filter", filter, "--format", "{{.Names}}"]));
}

/** `inspect` fails on a missing name, so the names that exist are asked for first. */
async function inspectExisting<T>(
  run: HostCommandRunner,
  kind: "network" | "volume",
  names: readonly string[],
  schema: z.ZodType<T[]>,
): Promise<T[]> {
  // Docker matches a part of the name; the exact comparison is ours.
  const listed = await runDocker(run, [kind, "ls", "--filter", "name=osinara-", "--format", "{{.Name}}"]);
  const existing = outputLines(listed).filter((name) => names.includes(name));
  if (existing.length === 0) return [];
  const output = await runDocker(run, [kind, "inspect", ...existing]);
  try {
    return schema.parse(JSON.parse(output));
  } catch (error) {
    throw unexpectedAnswer(error);
  }
}

export async function collectDockerResources(run: HostCommandRunner): Promise<DockerResources> {
  const applicationContainers = await listProjectContainers(run, APPLICATION_PROJECT);
  const tlsContainers = await listProjectContainers(run, TLS_PROJECT);
  const sandboxContainers = await listContainerNames(run, SANDBOX_FILTER);
  const volumes = await inspectExisting(
    run, "volume", [...APPLICATION_VOLUMES, CERTIFICATE_VOLUME], volumesSchema,
  );
  const networks = await inspectExisting(run, "network", APPLICATION_NETWORKS, networksSchema);
  return {
    applicationContainers,
    networks: networks.map(({ Labels, Name }) => ({ name: Name, project: Labels?.[PROJECT_LABEL] ?? null })),
    sandboxContainers,
    tlsContainers,
    volumes: volumes.map(({ CreatedAt, Labels, Name }) => ({
      createdAt: new Date(CreatedAt),
      name: Name,
      project: Labels?.[PROJECT_LABEL] ?? null,
    })),
  };
}
