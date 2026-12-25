/**
 * Compose and the other answers of Docker for the tests of the whole installation, on top of the
 * containers, volumes and networks of `FakeServer`.
 *
 * Exports:
 * - `FakeDocker`: `run` for every command of an installation, and one journal of commands, Telegram
 *   calls and locks in the order they happened.
 * - `createInstallTest`: `createTestContext` with that Docker connected.
 * - `putInstallation`: files of an unfinished installation, written by the installer's own code.
 * - `snapshotServer`: everything an installed server must keep.
 * - `failureOf`, `codeOf`: the error of work that has to fail; `locksOf`: the locks taken and released.
 *
 * Compose is modelled where the installation depends on it: `up` keeps right services, `up --wait` fails at
 * once on a restarting or unhealthy one, `edge` started alone is unhealthy, only `stop` clears that.
 */
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { onTestFinished } from "vitest";

import { generateInternalSecrets } from "../configuration.js";
import type { HostCommandRunner } from "../contracts.js";
import { commandFailure } from "../docker-setup/setup-host.test-support.js";
import { isInstallerError } from "../errors.js";
import { LAUNCHER_PATH, TLS_COMPOSE_PATH } from "../host-layout.js";
import type { InstallerLocks } from "../installer.js";
import {
  APPLICATION_NETWORKS, APPLICATION_PROJECT, APPLICATION_VOLUMES, CERTIFICATE_VOLUME, EDGE_NETWORK, POSTGRES_VOLUME,
  TLS_PROJECT,
} from "../state/docker-resources.js";
import { createFakeServer, PROJECT_LABEL, type FakeServer } from "../state/fake-server.test-support.js";
import { updateInstallationState, type InstallationState } from "../state/installation-state.js";
import { installationState, STARTED_AT } from "../state/installation.test-support.js";
import { stageInstallation } from "../state/stage-directory.js";
import {
  BOT_TOKEN, BOT_USERNAME, createTestContext, FakeTelegram, MODEL_KEY, PUBLIC_IPV4, releaseBundle, RELEASE_VERSION,
  type TestContext, type TestContextOverrides,
} from "./install-context.test-support.js";
import { buildEnvironment, releaseFiles, tlsFiles } from "./release-files.js";

export const OWNER_CODE = "owner-code-1";
/** Compose creates everything after the installation has started. */
const CREATED_AT = "2026-12-24T19:05:00Z";
const LINK_LIFETIME_MS = 15 * 60_000;
const APPLICATION_SERVICES = ["postgres", "migrate", "memory-embedding", "agent", "edge"] as const;
const ONE_SHOT = "migrate";
const PACKAGE_COMMANDS: readonly string[] = ["apt-get", "cloud-init", "dpkg"];
/** Commands that change the server; everything else only asks. */
const CHANGE = /^(?:application|proxy) (?:up|stop|restart|run)|^docker (?:run|rm|stop|volume rm|network rm)|^systemctl|^tar|^telegram (?:set|delete)Webhook/u;

interface ComposeCall {
  readonly args: readonly string[];
  readonly envFiles: readonly string[];
  readonly file: string;
  readonly project: "application" | "proxy";
  readonly timeoutMs: number;
}

export class FakeDocker {
  /** Runs before a command or a Telegram call of the journal is answered; throwing makes it fail. */
  public before: (line: string) => Promise<void> | void = () => undefined;
  public readonly composeCalls: ComposeCall[] = [];
  public readonly health = new Map<string, string>();
  public readonly journal: string[] = [];
  public logs = "last lines of the service\n";
  /** Whether the person presses "Start": the owner appears after the link was made. */
  public ownerOpensLink = false;
  public ownerLinkExpiresAt = new Date(Date.parse(STARTED_AT) + LINK_LIFETIME_MS).toISOString();
  private linkMade = false;

  public constructor(private readonly server: FakeServer) {}

  public get changes(): string[] {
    return this.journal.filter((line) => CHANGE.test(line));
  }

  /** Position in the journal of the first line that starts like this; a missing one fails the test. */
  public at(start: string): number {
    const found = this.journal.findIndex((line) => line.startsWith(start));
    if (found === -1) throw new Error(`${start} never happened: ${this.journal.join("\n")}`);
    return found;
  }

  public readonly telegram = async (method: string): Promise<void> => {
    this.journal.push(`telegram ${method}`);
    await this.before(`telegram ${method}`);
    if (this.linkMade && this.ownerOpensLink && method === "getWebhookInfo") this.server.database = "owned";
  };

  public readonly run: HostCommandRunner = async (input) => {
    const { args, command } = input;
    const compose = command === "docker" && args[0] === "compose" && args[1] !== "version"
      ? this.readCompose(args, input.timeoutMs) : null;
    const line = compose === null ? [command, ...args].join(" ") : [compose.project, ...compose.args].join(" ");
    this.journal.push(line);
    await this.before(line);
    if (compose !== null) {
      this.composeCalls.push(compose);
      return Buffer.from(this.compose(compose));
    }
    if (PACKAGE_COMMANDS.includes(command)) return Buffer.alloc(0);
    if (command === "du") return Buffer.from("487351240\t/var/lib/docker/volumes/model\n");
    if (line === "systemctl enable --now docker") {
      this.server.dockerAnswers = true;
      this.server.dockerInstalled = true;
      return Buffer.alloc(0);
    }
    const answer = command === "docker" ? this.describeDocker(args) : null;
    return answer === null ? await this.server.run(input) : Buffer.from(answer);
  };

  public setState(service: string, state: string, health = ""): void {
    this.server.containers = this.server.containers.map((container) =>
      container.name.endsWith(`-${service}-1`) ? { ...container, state } : container);
    this.health.set(service, health);
  }

  /** Everything runs, as after a finished installation. */
  public startEverything(): void {
    this.compose({ args: ["up"], envFiles: [], file: "", project: "proxy", timeoutMs: 1 });
    this.compose({ args: ["up"], envFiles: [], file: "", project: "application", timeoutMs: 1 });
  }

  private readCompose(args: readonly string[], timeoutMs: number): ComposeCall {
    const position = args.indexOf("--file");
    const file = args[position + 1]!;
    return {
      args: args.slice(position + 2),
      envFiles: args.slice(1, position).filter((argument) => argument !== "--env-file"),
      file,
      project: file === this.server.path(TLS_COMPOSE_PATH) ? "proxy" : "application",
      timeoutMs,
    };
  }

  private describeDocker(args: readonly string[]): string | null {
    const line = args.join(" ");
    if (line === "--version") return "Docker version 28.5.1, build e180ab8\n";
    if (!this.server.dockerAnswers) throw commandFailure("docker", "Cannot connect to the Docker daemon", 1);
    if (line.startsWith("version")) return "28.5.1\n";
    if (line.startsWith("info")) return "systemd|2|/var/lib/docker\n";
    if (line === "compose version --short") return "2.40.0\n";
    if (line.startsWith("image ls")) return "";
    if (line.startsWith("inspect")) return `{"ExitCode":0,"Health":{"Status":"healthy"},"OOMKilled":false}|0\n`;
    return line.includes("{{.Mountpoint}}") ? "/var/lib/docker/volumes/model\n" : null;
  }

  private compose({ args, envFiles, project }: ComposeCall): string {
    const [action] = args;
    const services = project === "proxy" ? ["traefik"] : [...APPLICATION_SERVICES];
    if (args.join(" ") === "config --services") return `${services.join("\n")}\n`;
    if (action === "config") {
      return envFiles.flatMap((path) => [...readFileSync(path, "utf8").matchAll(/^OSINARA_\w+_IMAGE=(\S+)$/gmu)])
        .map((match) => `${match[1]}\n`).join("") || "docker.io/library/traefik:v3\n";
    }
    if (action === "logs") return this.logs;
    if (action === "restart") return "";
    if (action === "run") {
      this.linkMade = true;
      return JSON.stringify({ bootstrapCode: OWNER_CODE, bootstrapExpiresAt: this.ownerLinkExpiresAt });
    }
    const named = args.filter((argument) => services.includes(argument));
    if (action === "ps") return this.list(project, named, args.includes("--quiet"));
    if (action === "stop") {
      for (const service of named) this.setState(service, "exited");
      return "";
    }
    if (action !== "up") throw new Error(`unexpected docker compose ${args.join(" ")}`);
    this.up(project, named.length === 0 ? services : named, args);
    return "";
  }

  private find(project: ComposeCall["project"], service: string) {
    const name = `${project === "proxy" ? TLS_PROJECT : APPLICATION_PROJECT}-${service}-1`;
    return this.server.containers.find((container) => container.name === name);
  }

  private list(project: ComposeCall["project"], named: readonly string[], onlyIds: boolean): string {
    const services = named.length > 0 ? named : project === "proxy" ? ["traefik"] : APPLICATION_SERVICES;
    return services.flatMap((service) => {
      const container = this.find(project, service);
      if (container === undefined) return [];
      if (onlyIds) return [`${container.id}\n`];
      const Health = container.state === "running" ? this.health.get(service) ?? "healthy" : "";
      return [`${JSON.stringify({ ExitCode: 0, Health, Service: service, State: container.state })}\n`];
    }).join("");
  }

  private up(project: ComposeCall["project"], services: readonly string[], args: readonly string[]): void {
    for (const service of services) {
      const stuck = this.find(project, service)?.state === "restarting" || this.health.get(service) === "unhealthy";
      if (args.includes("--wait") && stuck) {
        throw commandFailure("docker", `container ${service} is unhealthy`, 1);
      }
      this.create(project, service);
      const alone = service === "edge" && args.includes("--no-deps");
      this.setState(service, service === ONE_SHOT ? "exited" : "running", alone ? "unhealthy" : "healthy");
    }
  }

  private create(project: ComposeCall["project"], service: string): void {
    if (this.find(project, service) !== undefined) return;
    const { server } = this;
    const isProxy = project === "proxy";
    const labels = { [PROJECT_LABEL]: isProxy ? TLS_PROJECT : APPLICATION_PROJECT };
    const volumes = isProxy ? [CERTIFICATE_VOLUME]
      : service === "postgres" ? [POSTGRES_VOLUME]
        : service === "agent" ? APPLICATION_VOLUMES.filter((name) => name !== POSTGRES_VOLUME) : [];
    const networks = isProxy || service === "edge" ? [EDGE_NETWORK] : APPLICATION_NETWORKS.slice(0, 1);
    for (const [kind, names] of [["volumes", volumes], ["networks", networks]] as const) {
      const missing = names.filter((name) => !server[kind].some((resource) => resource.name === name));
      const owner = kind === "networks" ? { [PROJECT_LABEL]: APPLICATION_PROJECT } : labels;
      server[kind] = [...server[kind], ...missing.map((name) => ({ createdAt: CREATED_AT, labels: owner, name }))];
    }
    server.addContainer(service, { networks, project: labels[PROJECT_LABEL], volumes });
  }
}

/** The `/app/deploy` tree of the app image, as `tar -c` streams it. */
function deployArchive(): Buffer {
  const root = mkdtempSync(join(tmpdir(), "osinara-deploy-tree-"));
  try {
    for (const [path, text] of [
      ["controller/launcher.sh", "#!/bin/bash\n# launcher\n"],
      ["controller/main.sh", "#!/bin/bash\n# main\n"],
      ["systemd/osinara-deploy.service", `[Service]\nExecStart=${LAUNCHER_PATH}\n`],
      ["systemd/osinara-deploy.timer", "[Timer]\nUnit=osinara-deploy.service\n"],
    ] as const) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    const { status, stderr, stdout } = spawnSync("tar", ["-c", "-C", root, "."]);
    if (status !== 0) throw new Error(stderr.toString("utf8"));
    return stdout;
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

export interface InstallTest extends TestContext {
  readonly docker: FakeDocker;
  /** Locks in memory that write into the journal of `docker`. */
  readonly locks: InstallerLocks;
}

/** Must be called inside a running test. */
export function createInstallTest(overrides: Omit<TestContextOverrides, "run" | "server"> = {}): InstallTest {
  const server = createFakeServer();
  onTestFinished(() => server.dispose());
  server.imageArchive = deployArchive();
  const docker = new FakeDocker(server);
  const telegramBot = overrides.telegramBot ?? new FakeTelegram();
  telegramBot.onCall = docker.telegram;
  const test = createTestContext({ ...overrides, run: docker.run, server, telegramBot });
  const lock = (name: string) => async () => {
    docker.journal.push(`lock ${name}`);
    return async () => void docker.journal.push(`release ${name}`);
  };
  return { ...test, docker, locks: { deploy: lock("deploy"), install: lock("install") } };
}

/** The files of an installation as `runInstaller` leaves them, at any later phase. */
export async function putInstallation(
  { context }: Pick<InstallTest, "context">, change: Partial<InstallationState> = {},
): Promise<InstallationState> {
  const { cliVersion = RELEASE_VERSION, releaseVersion = RELEASE_VERSION, ...later } = change;
  const bundle = releaseBundle(releaseVersion);
  const state = installationState({ cliVersion, phase: "staged", releaseVersion });
  const { addressKind: kind, hostname, tlsMode } = { ...state, ...later };
  await stageInstallation({
    environment: buildEnvironment({
      botToken: BOT_TOKEN,
      botUsername: BOT_USERNAME,
      groqApiKey: null,
      hostname,
      modelApiKey: MODEL_KEY,
      publicIpv4: PUBLIC_IPV4,
      secrets: generateInternalSecrets(context.generateSecret),
    }),
    host: context.host,
    modelConfig: Buffer.from("{}\n"),
    release: releaseFiles(bundle),
    state,
    tlsFiles: tlsFiles(bundle, { hostname, kind, tlsMode }),
  });
  return await updateInstallationState(context.host, later);
}

export async function failureOf(work: Promise<unknown>): Promise<unknown> {
  return await work.then(() => { throw new Error("nothing failed"); }, (error: unknown) => error);
}

export async function codeOf(work: Promise<unknown>): Promise<string> {
  const error = await failureOf(work);
  if (!isInstallerError(error)) throw error;
  return error.code;
}

export const locksOf = ({ docker }: InstallTest): string[] => docker.journal.filter((line) => /^(?:lock|release) /u.test(line));

function readTree(directory: string): string[] {
  return readdirSync(directory).sort().flatMap((name) => {
    const path = join(directory, name);
    const metadata = lstatSync(path);
    const label = `${path} ${(metadata.mode & 0o777).toString(8)}`;
    if (metadata.isSymbolicLink()) return [`${label} -> ${readlinkSync(path)}`];
    return metadata.isDirectory() ? [label, ...readTree(path)] : [`${label} ${readFileSync(path).toString("base64")}`];
  });
}

/** Files with their modes and contents, units, Docker, the timer and the webhook. */
export function snapshotServer({ server, telegramBot }: Pick<InstallTest, "server" | "telegramBot">): unknown {
  return {
    containers: structuredClone(server.containers),
    files: [...readTree(dirname(server.host.paths.baseDir)), ...readTree(server.host.paths.systemdDir)],
    networks: structuredClone(server.networks),
    timerEnabled: server.timerEnabled,
    volumes: structuredClone(server.volumes),
    webhookUrl: telegramBot.webhookUrl,
  };
}
