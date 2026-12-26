/**
 * Osinara's two Compose projects as the installation uses them.
 *
 * Exports:
 * - `DockerStack` / `createDockerStack`: every Docker command of the installation in one place.
 * - `EDGE_SERVICE`: the only service that runs before the images of the others are downloaded.
 *
 * Every call may be repeated: Compose brings a service to the wanted state and leaves a right one alone.
 */
import { technicalCause } from "../docker-setup/command-failure.js";
import { InstallerError, isInstallerError } from "../errors.js";
import { parseBootstrapProcessOutput, type OwnerBootstrapCode } from "../host-contracts.js";
import {
  CURRENT_LINK, ENV_PATH, RELEASES_DIR, resolveCurrentRelease, TLS_COMPOSE_PATH, TLS_ENV_PATH,
} from "../host-layout.js";
import type { MemoryModelContainerState } from "../images/memory-model.js";
import { describeServiceTroubles, parseServiceStates } from "../service-states.js";
import { runDocker } from "../state/docker-resources.js";
import { pathOn } from "../state/durable-files.js";
import { readOwnerPresence, type OwnerPresence } from "../state/owner-presence.js";
import type { InstallContext } from "./context.js";
import { explainDockerFailure, UNKNOWN_FAILURE_CODE } from "./docker-failure.js";

export const EDGE_SERVICE = "edge";
const EDGE_IMAGE_PATTERN = /^OSINARA_EDGE_IMAGE=(\S+)$/mu;
const DATABASE_SERVICE = "postgres";
const MEMORY_SERVICE = "memory-embedding";
const MEMORY_MODEL_VOLUME = "osinara-production-memory-embedding-model-e5";
const TRAEFIK_SERVICE = "traefik";

const QUICK_TIMEOUT_MS = 2 * 60 * 1_000;
/** Compose applies its own ten minutes to each dependency in turn, so the whole may take longer. */
const START_TIMEOUT_MS = 30 * 60 * 1_000;
const START_WAIT_SECONDS = "600";
const TLS_WAIT_SECONDS = "120";
const PROXY_LOG_LINES = "500";
const FAILURE_LOG_LINES = "60";

export interface DockerStack {
  readonly applicationImages: () => Promise<string[]>;
  readonly createOwnerCode: () => Promise<OwnerBootstrapCode>;
  readonly edgeImage: () => Promise<string>;
  /** Asks the database, starting only `postgres` when it is down. */
  readonly findOwner: () => Promise<OwnerPresence>;
  readonly memoryModel: {
    readonly containerHealth: () => Promise<MemoryModelContainerState>;
    readonly downloadedBytes: () => Promise<number>;
    readonly recentLogs: () => Promise<string>;
    readonly start: () => Promise<void>;
  };
  readonly proxyImages: () => Promise<string[]>;
  readonly proxyLogs: () => Promise<string>;
  /** The only way to make Traefik ask for a certificate again after a refusal. */
  readonly restartProxy: () => Promise<void>;
  readonly startApplication: () => Promise<void>;
  readonly startEdge: () => Promise<void>;
  /** Returns whether Traefik was already running before this call. */
  readonly startProxy: () => Promise<{ wasRunning: boolean }>;
}

export function createDockerStack({ host, log, run }: Pick<InstallContext, "host" | "log" | "run">): DockerStack {
  const compose = async (
    file: string, envFiles: readonly string[], args: readonly string[], timeoutMs: number,
  ): Promise<Buffer> => await run({
    args: ["compose", ...envFiles.flatMap((path) => ["--env-file", path]), "--file", file, ...args],
    command: "docker",
    timeoutMs,
  });
  const application = async (args: readonly string[], timeoutMs = QUICK_TIMEOUT_MS): Promise<Buffer> => {
    const release = await resolveCurrentRelease(pathOn(host, CURRENT_LINK), pathOn(host, RELEASES_DIR));
    return await compose(release.composePath, [pathOn(host, ENV_PATH), release.releaseEnvPath], args, timeoutMs);
  };
  const proxy = (args: readonly string[], timeoutMs = QUICK_TIMEOUT_MS): Promise<Buffer> =>
    compose(pathOn(host, TLS_COMPOSE_PATH), [pathOn(host, TLS_ENV_PATH)], args, timeoutMs);

  /** What a person sees when Docker refuses; `action` continues the phrase "Не удалось…". */
  const explained = async <T>(action: string, perform: () => Promise<T>): Promise<T> => {
    try {
      return await perform();
    } catch (error) {
      throw explainDockerFailure(error, action, log.path);
    }
  };

  const lines = (bytes: Buffer): string[] =>
    [...new Set(bytes.toString("utf8").split("\n").map((line) => line.trim()).filter((line) => line !== ""))];
  const tail = async (project: typeof application, service: string, count: string): Promise<string> =>
    (await project(["logs", "--no-color", "--no-log-prefix", "--tail", count, service])).toString("utf8");

  /** Compose only says "exit 1"; which service and why is in its state and its own log. */
  const explainStart = async (error: unknown): Promise<unknown> => {
    const known = explainDockerFailure(error, "запустить Osinara", log.path);
    if (!isInstallerError(known) || known.code !== UNKNOWN_FAILURE_CODE) return known;
    const expected = lines(await application(["config", "--services"]));
    const troubles = describeServiceTroubles(expected, parseServiceStates(
      await application(["ps", "--all", "--format", "json"]),
    ));
    for (const { service } of troubles) {
      log.write("SERVICE_LOG", { service, tail: await tail(application, service, FAILURE_LOG_LINES) });
    }
    const names = troubles.map(({ description }) => description).join("; ");
    return new InstallerError(
      "OSINARA_INSTALL_SERVICES_FAILED",
      names === "" ? "Не удалось запустить Osinara" : `Osinara запустилась не полностью. ${names}`,
      {
        cause: technicalCause(error),
        hint: `Попробуйте ещё раз: медленный сервер мог просто не успеть. Если не поможет, причина записана в ${log.path}`,
      },
    );
  };

  /**
   * `up --wait` gives up at once on a service that Docker shows as restarting or unhealthy, even when the
   * reason is already gone: a crashed one sits in a pause of up to a minute. `edge` was started alone, has
   * nobody to pass its health check to and turns unhealthy while the others are still starting, so it
   * always starts afresh with them. The database is never stopped here: cut off while it creates itself for
   * the first time, it would not start again.
   */
  const stopStuckServices = async (): Promise<void> => {
    const stuck = parseServiceStates(await application(["ps", "--all", "--format", "json"]))
      .filter(({ Health, Service, State }) => Service !== DATABASE_SERVICE && (
        State === "restarting" || Health === "unhealthy"
        || (Service === EDGE_SERVICE && State === "running" && Health !== "healthy")))
      .map(({ Service }) => Service);
    if (stuck.length === 0) return;
    log.write("STUCK_SERVICES_STOPPED", { services: stuck });
    await application(["stop", ...stuck]);
  };

  const memoryContainer = async (): Promise<string> => {
    const [id] = lines(await application(["ps", "--all", "--quiet", MEMORY_SERVICE]));
    if (id === undefined) throw new Error(`Compose has no container of ${MEMORY_SERVICE}`);
    return id;
  };

  return {
    applicationImages: () => explained("прочитать состав Osinara", async () =>
      lines(await application(["config", "--images"]))),
    createOwnerCode: () => explained("получить ссылку владельца", async () =>
      parseBootstrapProcessOutput(await application([
        "run", "--no-deps", "--rm", "--entrypoint", "node", "agent", ".runtime/scripts/create-bootstrap-code.js",
      ]))),
    edgeImage: async () => {
      // `config --images edge` would also list everything edge depends on.
      const release = await resolveCurrentRelease(pathOn(host, CURRENT_LINK), pathOn(host, RELEASES_DIR));
      const image = EDGE_IMAGE_PATTERN.exec(await host.fs.readFile(release.releaseEnvPath, "utf8"))?.[1];
      if (image === undefined) throw new Error("release.env does not name the edge image");
      return image;
    },
    findOwner: async () => {
      const running = await readOwnerPresence(run);
      if (running.kind !== "unknown") return running;
      try {
        await application(["up", "--detach", "--no-build", "--wait", DATABASE_SERVICE], START_TIMEOUT_MS);
      } catch (error) {
        return { cause: error, kind: "unknown" };
      }
      return await readOwnerPresence(run);
    },
    memoryModel: {
      containerHealth: async () => {
        const answer = await runDocker(run, ["inspect", "--format", "{{json .State}}|{{.RestartCount}}", await memoryContainer()]);
        const separator = answer.lastIndexOf("|");
        const state = JSON.parse(answer.slice(0, separator)) as {
          ExitCode: number; Health?: { Status: MemoryModelContainerState["health"] }; OOMKilled: boolean;
        };
        return {
          exitCode: state.ExitCode,
          health: state.Health?.Status ?? "starting",
          oomKilled: state.OOMKilled,
          restartCount: Number(answer.slice(separator + 1)),
        };
      },
      downloadedBytes: async () => {
        const mountpoint = (await runDocker(run, ["volume", "inspect", "--format", "{{.Mountpoint}}", MEMORY_MODEL_VOLUME])).trim();
        // Allocated blocks, not file sizes: the downloader creates its files at full length first.
        const usage = await run({
          args: ["--summarize", "--block-size=1", mountpoint], command: "du", timeoutMs: QUICK_TIMEOUT_MS,
        });
        return Number.parseInt(usage.toString("utf8"), 10);
      },
      recentLogs: () => tail(application, MEMORY_SERVICE, FAILURE_LOG_LINES),
      start: () => explained("запустить поиск по памяти", async () => {
        await application(["up", "--detach", "--no-build", "--no-deps", MEMORY_SERVICE], START_TIMEOUT_MS);
      }),
    },
    proxyImages: () => explained("прочитать настройки HTTPS", async () => lines(await proxy(["config", "--images"]))),
    proxyLogs: () => tail(proxy, TRAEFIK_SERVICE, PROXY_LOG_LINES),
    restartProxy: () => explained("перезапустить службу HTTPS", async () => {
      await proxy(["restart", TRAEFIK_SERVICE]);
    }),
    startApplication: async () => {
      try {
        await stopStuckServices();
        await application([
          "up", "--detach", "--remove-orphans", "--no-build", "--wait", "--wait-timeout", START_WAIT_SECONDS,
        ], START_TIMEOUT_MS);
      } catch (error) {
        throw await explainStart(error);
      }
    },
    // Alone and without waiting for health: it has nobody behind it yet and answers "502", which is
    // enough to prove the address before gigabytes are downloaded.
    startEdge: () => explained("запустить приём сообщений", async () => {
      await application(["up", "--detach", "--no-build", "--no-deps", EDGE_SERVICE]);
    }),
    startProxy: () => explained("запустить службу HTTPS", async () => {
      const before = parseServiceStates(await proxy(["ps", "--all", "--format", "json"]));
      await proxy(["up", "--detach", "--no-build", "--wait", "--wait-timeout", TLS_WAIT_SECONDS], START_TIMEOUT_MS);
      return { wasRunning: before.some(({ Service, State }) => Service === TRAEFIK_SERVICE && State === "running") };
    }),
  };
}
