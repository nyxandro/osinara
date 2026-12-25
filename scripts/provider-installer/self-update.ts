/**
 * Keeps the `osinara` program at the version of the Osinara it serves.
 *
 * Exports:
 * - `ensureCliMatchesRelease`: before a command, replaces a program older than the release and lets
 *   the right one do the command. A failure is a warning, never a refusal of the command.
 * - `worksWithInstalledRelease`: the command lines this concerns.
 * - `readInstalledReleaseVersion`, `createProgramDownload`, `createProgramReplacement`,
 *   `createHandOver`: its adapters on a real server.
 * - `createSelfUpdate`: all of it wired.
 *
 * Updates of Osinara cannot replace the program themselves: their systemd unit sees /usr/local as
 * read-only. Without this step the program stayed at the version of the installation, and its
 * commands broke as soon as a release changed the layout on the server.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import type { InstallerOutput, InstallLog, ProgressReporter, StepHandle } from "./contracts.js";
import { isVersionAtLeast } from "./docker-setup/docker-status.js";
import { describeError, InstallerError, isInstallerError } from "./errors.js";
import { CURRENT_LINK, RELEASES_DIR, resolveCurrentRelease } from "./host-layout.js";
import { formatMegabytes } from "./images/megabytes.js";
import { readBodyChunks, releaseAssetUrl } from "./release-assets.js";

export const CLI_PROGRAM_PATH = "/usr/local/bin/osinara";
/** One line, "VERSION SHA256". install.sh learns from it which version is installed. */
export const CLI_RECORD_PATH = "/usr/local/lib/osinara/cli-release";

const PROGRAM_ASSET_NAME = "osinara-linux-x64";
const CHECKSUM_FILE_PATTERN = new RegExp(`^([0-9a-f]{64})  ${PROGRAM_ASSET_NAME}\\n$`, "u");
const PROGRAM_MODE = 0o755;
/** install.sh names its unfinished copy the same way. */
const UNFINISHED_COPY_PREFIX = ".osinara.";
/** Marks the second start of the same command. */
const HANDED_OVER_VARIABLE = "OSINARA_CLI_HANDED_OVER";
/** Limits the lack of movement, not the time of the whole download. */
const DOWNLOAD_STALL_MS = 20_000;

const COMMANDS_OF_AN_INSTALLATION: ReadonlySet<string> = new Set([
  "config", "doctor", "logs", "owner-bootstrap", "restart", "status",
]);
const HELP_REQUESTS: readonly string[] = ["help", "--help", "-h"];

const manifestSchema = z.object({
  // Only this field: the program must read manifests of releases newer than itself.
  version: z.string().regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u),
});

/** A checked, executable file on the disk of the program it is going to replace. */
export interface DownloadedProgram {
  readonly path: string;
  readonly sha256: string;
  readonly version: string;
}

export type SelfUpdateOutcome =
  | { readonly kind: "continue" }
  | { readonly exitCode: number; readonly kind: "handed-over" };

export interface SelfUpdateDependencies {
  readonly download: (version: string) => Promise<DownloadedProgram>;
  readonly embeddedVersion: string;
  /** This process was already started by the previous version for the same command. */
  readonly handedOver: boolean;
  readonly log: InstallLog;
  readonly output: InstallerOutput;
  /** Null when Osinara is not installed on this server. */
  readonly readInstalledReleaseVersion: () => Promise<string | null>;
  /** Resolves to the exit code; rejects only when the new program did not start at all. */
  readonly reexec: () => Promise<number>;
  readonly replace: (program: DownloadedProgram) => Promise<void>;
}

const CONTINUE: SelfUpdateOutcome = { kind: "continue" };

export function worksWithInstalledRelease(argv: readonly string[]): boolean {
  if (argv.some((argument) => HELP_REQUESTS.includes(argument))) return false;
  const command = argv.find((argument) => !argument.startsWith("-"));
  return command !== undefined && COMMANDS_OF_AN_INSTALLATION.has(command);
}

export async function ensureCliMatchesRelease(dependencies: SelfUpdateDependencies): Promise<SelfUpdateOutcome> {
  const { embeddedVersion, log, output } = dependencies;
  let version: string | null;
  try {
    version = await dependencies.readInstalledReleaseVersion();
  } catch (error) {
    // The command reads the same files next and explains to the person what is wrong with them.
    log.write("CLI_SELF_UPDATE_RELEASE_UNREADABLE", { error });
    return CONTINUE;
  }
  // Only forward. A program newer than its server appears when the installation command is repeated there;
  // an older one may not know how to update itself and would stay behind for good.
  if (version === null || isVersionAtLeast(embeddedVersion, version)) return CONTINUE;
  if (dependencies.handedOver) {
    log.write("CLI_SELF_UPDATE_LOOP_STOPPED", { embeddedVersion, version });
    output.warning(
      `Программа osinara обновлена, но её версия всё равно ${embeddedVersion}, а на сервере Osinara ${version}. `
      + "Выполняю команду как есть; если она ответит ошибкой, вставьте команду установки ещё раз",
    );
    return CONTINUE;
  }
  try {
    await dependencies.replace(await dependencies.download(version));
    log.write("CLI_SELF_UPDATED", { from: embeddedVersion, version });
    return { exitCode: await dependencies.reexec(), kind: "handed-over" };
  } catch (error) {
    log.write("CLI_SELF_UPDATE_FAILED", { embeddedVersion, error, version });
    output.warning(
      `Не удалось обновить программу osinara с версии ${embeddedVersion} до ${version}: `
      + `${describeError(error).explanations.join(". ")}. `
      + "Команду выполняет прежняя программа, обновление повторится при следующей команде",
    );
    return CONTINUE;
  }
}

export async function readInstalledReleaseVersion(
  currentLink: string = CURRENT_LINK,
  releasesDir: string = RELEASES_DIR,
): Promise<string | null> {
  try {
    await lstat(currentLink);
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    // EACCES: started without administrator rights, and the command itself explains that.
    if (code === "ENOENT" || code === "EACCES") return null;
    throw error;
  }
  const { manifestPath } = await resolveCurrentRelease(currentLink, releasesDir);
  return manifestSchema.parse(JSON.parse(await readFile(manifestPath, "utf8"))).version;
}

interface StallGuard {
  readonly moved: () => void;
  readonly signal: AbortSignal;
  readonly stop: () => void;
}

function guardAgainstStall(limitMs: number): StallGuard {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new InstallerError(
    "OSINARA_CLI_UPDATE_STALLED",
    `GitHub не присылал ничего ${Math.round(limitMs / 1_000)} с`,
  )), limitMs);
  return { moved: () => void timer.refresh(), signal: controller.signal, stop: () => clearTimeout(timer) };
}

export function createProgramDownload(input: {
  /** On the disk of the program: a rename replaces it at once only within one disk. */
  readonly directory: string;
  readonly fetch: typeof globalThis.fetch;
  readonly progress: ProgressReporter;
  readonly stallMs?: number;
}): SelfUpdateDependencies["download"] {
  const request = async (version: string, name: string, guard: StallGuard): Promise<Response> => {
    const response = await input.fetch(releaseAssetUrl(version, name), { signal: guard.signal });
    guard.moved();
    if (!response.ok) throw new Error(`GitHub answered HTTP ${response.status} for ${name}`);
    return response;
  };

  const save = async (response: Response, path: string, guard: StallGuard, step: StepHandle): Promise<string> => {
    const totalBytes = Number(response.headers.get("content-length"));
    const hash = createHash("sha256");
    const file = await open(path, "wx", PROGRAM_MODE);
    try {
      let savedBytes = 0;
      for await (const chunk of readBodyChunks(response)) {
        guard.moved();
        hash.update(chunk);
        await file.writeFile(chunk);
        savedBytes += chunk.byteLength;
        step.update(totalBytes > 0
          ? `${formatMegabytes(savedBytes)} из ${formatMegabytes(totalBytes)}`
          : formatMegabytes(savedBytes));
      }
      // The mode given to `open` is cut by the umask of whoever started the command.
      await file.chmod(PROGRAM_MODE);
      await file.sync();
    } finally {
      await file.close();
    }
    return hash.digest("hex");
  };

  /** Ctrl+C during a download leaves 130 MB behind. A parallel command that loses its copy only warns. */
  const removeUnfinishedCopies = async (): Promise<void> => {
    const names = (await readdir(input.directory)).filter((name) => name.startsWith(UNFINISHED_COPY_PREFIX));
    await Promise.all(names.map((name) => rm(join(input.directory, name), { force: true })));
  };

  return async (version) => await input.progress.step(
    `Обновляю программу osinara до версии ${version}`,
    async (step) => {
      const path = join(input.directory, `${UNFINISHED_COPY_PREFIX}${randomUUID()}`);
      const guard = guardAgainstStall(input.stallMs ?? DOWNLOAD_STALL_MS);
      try {
        const checksumFile = await (await request(version, `${PROGRAM_ASSET_NAME}.sha256`, guard)).text();
        const expected = CHECKSUM_FILE_PATTERN.exec(checksumFile)?.[1];
        if (expected === undefined) throw new Error(`Unexpected checksum file: ${checksumFile.slice(0, 200)}`);
        await removeUnfinishedCopies();
        const sha256 = await save(await request(version, PROGRAM_ASSET_NAME, guard), path, guard, step);
        if (sha256 !== expected) {
          throw new InstallerError(
            "OSINARA_CLI_UPDATE_CHECKSUM_MISMATCH",
            "Скачанная программа не совпала с той, что выпустили разработчики, и не установлена",
            { cause: new Error(`expected ${expected}, downloaded ${sha256}`) },
          );
        }
        return { path, sha256, version };
      } catch (error) {
        await rm(path, { force: true });
        if (isInstallerError(error)) throw error;
        throw new InstallerError(
          "OSINARA_CLI_UPDATE_DOWNLOAD_FAILED",
          "Новую версию не удалось скачать с GitHub",
          { cause: error },
        );
      } finally {
        guard.stop();
      }
    },
  );
}

export function createProgramReplacement(paths: {
  readonly programPath: string;
  readonly recordPath: string;
}): SelfUpdateDependencies["replace"] {
  return async ({ path, sha256, version }) => {
    try {
      // The record goes first: until the rename it does not match the old program and means nothing.
      await mkdir(dirname(paths.recordPath), { recursive: true });
      await writeFile(paths.recordPath, `${version} ${sha256}\n`);
      await rename(path, paths.programPath);
    } catch (error) {
      await rm(path, { force: true });
      throw new InstallerError(
        "OSINARA_CLI_UPDATE_REPLACE_FAILED",
        `Не удалось заменить файл ${paths.programPath}`,
        { cause: error },
      );
    }
  };
}

/**
 * Gives the terminal to the new program and waits for it. A child instead of replacing this process:
 * Node's `process.execve` is still experimental.
 */
export function createHandOver(input: {
  readonly argv: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly programPath: string;
  /** `process` on a real server. */
  readonly signals: {
    readonly off: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown;
    readonly on: (signal: NodeJS.Signals, listener: (signal: NodeJS.Signals) => void) => unknown;
  };
}): SelfUpdateDependencies["reexec"] {
  return async () => await new Promise<number>((resolve, reject) => {
    const child = spawn(input.programPath, [...input.argv], {
      env: { ...input.env, [HANDED_OVER_VARIABLE]: "1" },
      stdio: "inherit",
    });
    // Ctrl+C reaches the child from the terminal by itself; this process only has to outlive it.
    const outlive = (): void => undefined;
    const passOn = (signal: NodeJS.Signals): void => void child.kill(signal);
    input.signals.on("SIGINT", outlive);
    input.signals.on("SIGHUP", passOn);
    input.signals.on("SIGTERM", passOn);
    const finish = (): void => {
      input.signals.off("SIGINT", outlive);
      input.signals.off("SIGHUP", passOn);
      input.signals.off("SIGTERM", passOn);
    };
    child.on("error", (error) => {
      // A started child reports here only a signal that did not reach it: the command is being done.
      if (child.pid !== undefined) return;
      finish();
      reject(new InstallerError(
        "OSINARA_CLI_UPDATE_START_FAILED",
        "Новая версия программы не запустилась",
        { cause: error },
      ));
    });
    child.on("exit", (exitCode, signal) => {
      finish();
      resolve(exitCode ?? 128 + constants.signals[signal!]);
    });
  });
}

/**
 * `output` and `progress` must write to stderr: with `--json` another program reads stdout.
 */
export function createSelfUpdate(input: {
  readonly argv: readonly string[];
  readonly embeddedVersion: string;
  readonly fetch: typeof globalThis.fetch;
  readonly log: InstallLog;
  readonly output: InstallerOutput;
  readonly progress: ProgressReporter;
}): () => Promise<SelfUpdateOutcome> {
  return async () => {
    if (!worksWithInstalledRelease(input.argv)) return CONTINUE;
    return await ensureCliMatchesRelease({
      download: createProgramDownload({
        directory: dirname(CLI_PROGRAM_PATH),
        fetch: input.fetch,
        progress: input.progress,
      }),
      embeddedVersion: input.embeddedVersion,
      handedOver: process.env[HANDED_OVER_VARIABLE] !== undefined,
      log: input.log,
      output: input.output,
      readInstalledReleaseVersion: async () => await readInstalledReleaseVersion(),
      reexec: createHandOver({
        argv: input.argv,
        env: process.env,
        programPath: CLI_PROGRAM_PATH,
        signals: process,
      }),
      replace: createProgramReplacement({ programPath: CLI_PROGRAM_PATH, recordPath: CLI_RECORD_PATH }),
    });
  };
}
