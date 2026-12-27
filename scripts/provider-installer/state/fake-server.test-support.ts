/**
 * A server in a temporary directory: real files, and Docker and systemd that live in memory.
 *
 * Exports:
 * - `FakeServer`: files through the real file system, `run` for docker, systemctl, tar and bash.
 * - `createFakeServer`: the test must call `dispose`.
 *
 * Key constructs:
 * - `killEverywhere`: kills an operation at each of its changes. That change of files, Docker, systemd or
 *   Telegram is cut short (half of a file is written, one entry of a tree is deleted, one of several
 *   containers is removed) and every later call fails, like in a process that no longer exists.
 * - Docker refuses to delete a used volume or network, so a wrong order of removal fails here too.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as nodeFs from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { HostCommandRunner, InstallLog } from "../contracts.js";
import { relocate } from "../host-layout.js";
import { HostCommandError, runHostCommand } from "../process-runner.js";
import {
  APPLICATION_NETWORKS,
  APPLICATION_PROJECT,
  APPLICATION_VOLUMES,
  CERTIFICATE_VOLUME,
  EDGE_NETWORK,
  POSTGRES_VOLUME,
  TLS_PROJECT,
} from "./docker-resources.js";
import type { HostFilesystem, InstallationHost } from "./durable-files.js";
import type { OwnerPresence } from "./owner-presence.js";

class Killed extends Error {}

export interface FakeContainer {
  readonly id: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly name: string;
  readonly networks: readonly string[];
  readonly state: string;
  readonly volumes: readonly string[];
}

export interface FakeResource {
  readonly createdAt: string;
  readonly labels: Readonly<Record<string, string>> | null;
  readonly name: string;
}

/** What the database of a running `postgres` answers. */
export type FakeDatabase = "broken" | "empty" | "owned" | "without-tables";

export const PROJECT_LABEL = "com.docker.compose.project";
const SERVICE_LABEL = "com.docker.compose.service";
const SANDBOX_LABEL = "dev.osinara.sandbox.project";

export class FakeServer {
  public containers: FakeContainer[] = [];
  public database: FakeDatabase = "empty";
  public dockerAnswers = true;
  public dockerInstalled = true;
  /** The `/app/deploy` tree of the release image, as `tar -c` prints it. */
  public imageArchive: Buffer = Buffer.alloc(0);
  public networks: FakeResource[] = [];
  /** Docker resources still present when `/opt/osinara` left its place. */
  public resourcesAtDiscard: string[] | null = null;
  public timerEnabled = false;
  public volumes: FakeResource[] = [];
  public webhookUrl: string | null = "";
  public readonly calls: string[] = [];
  public readonly fileEvents: string[] = [];
  public readonly host: InstallationHost;
  public readonly logEvents: string[] = [];
  public readonly log: InstallLog = {
    path: "/var/log/osinara-install.log",
    redact: () => undefined,
    write: (event) => void this.logEvents.push(event),
  };

  private changes = 0;
  private dead = false;
  private killAtChange = Number.POSITIVE_INFINITY;

  public constructor(private readonly root: string) {
    this.host = {
      fs: this.createFilesystem(),
      owner: { gid: process.getgid?.() ?? 0, uid: process.getuid?.() ?? 0 },
      paths: {
        baseDir: join(root, "opt/osinara"),
        discardedDir: join(root, "opt/.osinara-discarded"),
        stagingDir: join(root, "opt/.osinara-staging"),
        systemdDir: join(root, "etc/systemd/system"),
      },
    };
    mkdirSync(join(root, "opt"), { recursive: true });
    mkdirSync(this.host.paths.systemdDir, { recursive: true });
  }

  public dispose(): void {
    rmSync(this.root, { force: true, recursive: true });
  }

  /** `path` is the production path, for example `ENV_PATH`. */
  public path(path: string): string {
    return relocate(path, this.host.paths.baseDir);
  }

  public put(path: string, content: string, mode = 0o600): string {
    const target = this.path(path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content, { mode });
    return target;
  }

  public putUnit(name: string, content: string): string {
    const target = join(this.host.paths.systemdDir, name);
    writeFileSync(target, content, { mode: 0o644 });
    return target;
  }

  /** Number of changes made since the last `revive`. */
  public get changeCount(): number {
    return this.changes;
  }

  /**
   * Runs `operation` once to count its changes, then once per change with a kill at that change.
   * `arrange` restores the server before every run; `check` sees what the kill left, after `revive`.
   */
  public async killEverywhere(steps: {
    readonly arrange: () => Promise<void> | void;
    readonly check: (change: number) => Promise<void> | void;
    readonly operation: () => Promise<unknown>;
  }): Promise<void> {
    await steps.arrange();
    this.revive();
    await steps.operation();
    const total = this.changes;
    if (total < 2) throw new Error(`nothing to kill: ${total} changes`);
    for (let change = 0; change < total; change += 1) {
      this.revive();
      await steps.arrange();
      this.killAt(change);
      const survived = await steps.operation().then(() => true, () => false);
      if (survived || !this.dead) throw new Error(`change ${change} was not killed`);
      this.revive();
      await steps.check(change);
    }
  }

  private killAt(change: number): void {
    this.changes = 0;
    this.dead = false;
    this.killAtChange = change;
  }

  /** The next run of the program. */
  public revive(): void {
    this.killAt(Number.POSITIVE_INFINITY);
  }

  /** Everything the released Compose files create. */
  public startEverything(createdAt: string): void {
    const project = (name: string) => ({ [PROJECT_LABEL]: name });
    this.volumes = [
      ...APPLICATION_VOLUMES.map((name) => ({ createdAt, labels: project(APPLICATION_PROJECT), name })),
      { createdAt, labels: project(TLS_PROJECT), name: CERTIFICATE_VOLUME },
    ];
    this.networks = APPLICATION_NETWORKS
      .map((name) => ({ createdAt, labels: project(APPLICATION_PROJECT), name }));
    this.addContainer("postgres", { networks: APPLICATION_NETWORKS.slice(0, 1), volumes: [POSTGRES_VOLUME] });
    this.addContainer("agent", { networks: APPLICATION_NETWORKS.slice(0, 2), volumes: APPLICATION_VOLUMES.slice(2) });
    this.addContainer("edge", { networks: [EDGE_NETWORK] });
    this.addContainer("migrate", { state: "exited" });
    this.addContainer("traefik", { networks: [EDGE_NETWORK], project: TLS_PROJECT, volumes: [CERTIFICATE_VOLUME] });
  }

  public addContainer(service: string, options: {
    readonly networks?: readonly string[];
    readonly project?: string;
    readonly state?: string;
    readonly volumes?: readonly string[];
  } = {}): void {
    const project = options.project ?? APPLICATION_PROJECT;
    const name = `${project}-${service}-1`;
    this.containers.push({
      id: `id-${name}`,
      labels: { [PROJECT_LABEL]: project, [SERVICE_LABEL]: service },
      name,
      networks: options.networks ?? [],
      state: options.state ?? "running",
      volumes: options.volumes ?? [],
    });
  }

  public addSandboxContainer(): void {
    this.containers.push({
      id: "id-sandbox",
      labels: { [SANDBOX_LABEL]: APPLICATION_PROJECT },
      name: "osinara-sandbox-1",
      networks: [],
      state: "running",
      volumes: [],
    });
  }

  public readonly webhook = {
    currentUrl: async (): Promise<string | null> => {
      this.requireAlive();
      this.calls.push("telegram getWebhookInfo");
      return this.webhookUrl;
    },
    remove: async (): Promise<void> => await this.change(async () => {
      this.calls.push("telegram deleteWebhook");
      this.webhookUrl = "";
    }),
  };

  /** Where the person's answer about the owner would come from; counts how often it was needed. */
  public findOwnerCalls = 0;
  public findOwnerResult: OwnerPresence = { kind: "absent" };
  public readonly findOwner = async (): Promise<OwnerPresence> => {
    this.requireAlive();
    this.findOwnerCalls += 1;
    return this.findOwnerResult;
  };

  public readonly run: HostCommandRunner = async (input) => {
    this.requireAlive();
    this.calls.push(`${input.command} ${input.args.join(" ")}`);
    switch (input.command) {
      case "docker":
        return await this.docker(input.args);
      case "systemctl":
        return await this.systemctl(input.args);
      case "tar":
        return await this.change(async () => await runHostCommand(input));
      case "bash":
        return await runHostCommand(input);
      default:
        throw new Error(`unexpected command ${input.command}`);
    }
  };

  private requireAlive(): void {
    if (this.dead) throw new Killed();
  }

  private async change<T>(full: () => Promise<T>, partial?: () => Promise<unknown>): Promise<T> {
    this.requireAlive();
    if (this.changes >= this.killAtChange) {
      this.dead = true;
      await partial?.();
      throw new Killed();
    }
    this.changes += 1;
    return await full();
  }

  private commandFailure(command: string, stderr: string): HostCommandError {
    return new HostCommandError(
      "OSINARA_INSTALL_HOST_COMMAND_FAILED",
      `Команда ${command} завершилась с ошибкой (код 1)`,
      { command, exitCode: 1, signal: null, stderr, timedOut: false },
    );
  }

  private async systemctl(args: readonly string[]): Promise<Buffer> {
    const unit = args.at(-1)!;
    if (args[0] !== "daemon-reload") {
      const known = await nodeFs.access(join(this.host.paths.systemdDir, unit)).then(() => true, () => false);
      if (!known) throw this.commandFailure("systemctl", `Unit file ${unit} does not exist.`);
    }
    await this.change(async () => {
      if (args[0] === "enable") this.timerEnabled = true;
      if (args[0] === "disable") this.timerEnabled = false;
    });
    return Buffer.alloc(0);
  }

  private async docker(args: readonly string[]): Promise<Buffer> {
    if (args[0] === "run") return this.imageArchive;
    return Buffer.from(await this.answerDocker(args), "utf8");
  }

  private async answerDocker(args: readonly string[]): Promise<string> {
    if (!this.dockerAnswers) throw this.commandFailure("docker", "Cannot connect to the Docker daemon");
    const [subject, action] = args;
    if (subject === "ps") return this.listContainers(args);
    if (subject === "exec") return this.answerSql(args);
    if (subject === "stop") return await this.change(async () => "");
    if (subject === "rm") {
      const ids = args.filter((argument) => argument.startsWith("id-"));
      const remove = async (removed: readonly string[]): Promise<string> => {
        this.containers = this.containers.filter(({ id }) => !removed.includes(id));
        return "";
      };
      return await this.change(async () => await remove(ids), async () => await remove(ids.slice(0, 1)));
    }
    if (subject === "volume" || subject === "network") return await this.resource(subject, action!, args.slice(2));
    throw new Error(`unexpected docker command: ${args.join(" ")}`);
  }

  private listContainers(args: readonly string[]): string {
    const filter = args[args.indexOf("--filter") + 1]!;
    const [kind, ...rest] = filter.split("=");
    const matching = this.containers.filter(({ labels, networks }) => kind === "network"
      ? networks.includes(rest.join("="))
      : labels[rest[0]!] === rest[1]);
    return matching.map(({ id, labels, name, state }) => args.at(-1)!.includes("{{.ID}}")
      ? `${id}|${name}|${state}|${labels[SERVICE_LABEL] ?? ""}\n`
      : `${name}\n`).join("");
  }

  private answerSql(args: readonly string[]): string {
    const container = this.containers.find(({ id }) => id === args[1]);
    if (container?.state !== "running" || this.database === "broken") {
      throw this.commandFailure("docker", "FATAL: database \"osinara\" does not exist");
    }
    if (args.at(-1)!.includes("to_regclass")) return this.database === "without-tables" ? "f\n" : "t\n";
    return this.database === "owned" ? "t\n" : "f\n";
  }

  private async resource(kind: "network" | "volume", action: string, args: readonly string[]): Promise<string> {
    const key = kind === "volume" ? "volumes" : "networks";
    if (action === "ls") {
      const part = args[args.indexOf("--filter") + 1]!.replace("name=", "");
      return this[key].filter(({ name }) => name.includes(part)).map(({ name }) => `${name}\n`).join("");
    }
    const found = args.map((wanted) => this[key].find(({ name }) => name === wanted));
    if (found.includes(undefined)) throw this.commandFailure("docker", `no such ${kind}`);
    if (action === "inspect") {
      return JSON.stringify(found.map((resource) => ({
        CreatedAt: resource!.createdAt, Driver: "local", Labels: resource!.labels, Name: resource!.name,
      })));
    }
    if (action !== "rm") throw new Error(`unexpected docker ${kind} ${action}`);
    const user = this.containers.find((container) => container[key].includes(args[0]!));
    if (user !== undefined) throw this.commandFailure("docker", `${kind} is in use by ${user.name}`);
    return await this.change(async () => {
      this[key] = this[key].filter(({ name }) => name !== args[0]);
      return "";
    });
  }

  private createFilesystem(): HostFilesystem {
    const read = async <Result>(call: () => Promise<Result>): Promise<Result> => {
      this.requireAlive();
      return await call();
    };
    const label = (path: unknown): string => String(path).slice(this.root.length + 1);
    const filesystem = {
      access: async (path: string, mode?: number) => {
        this.requireAlive();
        if (basename(path) !== "dockerd") return await nodeFs.access(path, mode);
        if (!this.dockerInstalled) throw new Error("no dockerd");
      },
      lstat: async (path: string) => await read(() => nodeFs.lstat(path)),
      mkdir: async (path: string, options?: { mode?: number; recursive?: boolean }) =>
        await this.change(async () => await nodeFs.mkdir(path, options)),
      open: async (path: string, flags: number, mode?: number) => {
        this.requireAlive();
        const handle = await nodeFs.open(path, flags, mode);
        return {
          chmod: async (value: number) => await this.change(async () => await handle.chmod(value)),
          chown: async () => this.requireAlive(),
          // A dead process holds no descriptors.
          close: async () => await handle.close(),
          stat: async () => await handle.stat(),
          // The disk of the machine that runs the tests has nothing to gain from a real flush.
          sync: async () => {
            this.requireAlive();
            this.fileEvents.push(`sync ${label(path)}`);
          },
          writeFile: async (bytes: Buffer) => await this.change(async () => {
            this.fileEvents.push(`write ${label(path)}`);
            await handle.writeFile(bytes);
          }, async () => await handle.writeFile(bytes.subarray(0, Math.floor(bytes.length / 2)))),
        };
      },
      readFile: async (path: string, encoding?: "utf8") =>
        await read<Buffer | string>(() => nodeFs.readFile(path, encoding)),
      readdir: async (path: string) => await read(() => nodeFs.readdir(path)),
      readlink: async (path: string) => await read(() => nodeFs.readlink(path)),
      realpath: async (path: string) => await read(() => nodeFs.realpath(path)),
      rename: async (from: string, to: string) => await this.change(async () => {
        await nodeFs.rename(from, to);
        this.fileEvents.push(`rename ${label(from)} -> ${label(to)}`);
        if (from !== this.host.paths.baseDir) return;
        this.resourcesAtDiscard = [...this.containers, ...this.volumes, ...this.networks].map(({ name }) => name);
      }),
      rm: async (path: string, options?: { force?: boolean; recursive?: boolean }) => {
        this.requireAlive();
        const present = await nodeFs.lstat(path).catch(() => null);
        if (present === null) return await nodeFs.rm(path, options);
        return await this.change(async () => await nodeFs.rm(path, options), async () => {
          if (!present.isDirectory()) return;
          const [first] = await nodeFs.readdir(path);
          if (first !== undefined) await nodeFs.rm(join(path, first), { force: true, recursive: true });
        });
      },
      symlink: async (target: string, path: string) =>
        await this.change(async () => await nodeFs.symlink(target, path)),
    };
    return filesystem as unknown as HostFilesystem;
  }
}

export function createFakeServer(): FakeServer {
  return new FakeServer(mkdtempSync(join(tmpdir(), "osinara-state-")));
}
