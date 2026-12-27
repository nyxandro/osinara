/**
 * apt-get as an installer may use it on someone else's server.
 *
 * Exports:
 * - `createAptClient`: waiting for the first boot, finishing what was cut off, refreshing lists,
 *   installing packages.
 * - `AptClient` / `AptDeps`.
 *
 * Key constructs:
 * - `runQueued`: a fresh server installs its own updates for minutes after creation, and apt waits for its
 *   locks only partly and in silence. So apt is told not to wait at all: it then names the program in
 *   the way, the person sees it, and the command is repeated until the queue is free.
 * - `--no-remove`: without it `-y` lets apt delete the owner's packages that conflict with Docker's.
 * - Packages are downloaded in a separate run: a broken download changes nothing and can be repeated
 *   from another source, while an interrupted installation leaves the package database locked.
 */
import type { HostCommandRunner, InstallLog, StepHandle } from "../contracts.js";
import { HostCommandError, SAFE_HOST_PATH } from "../process-runner.js";
import { AptError, classifyAptFailure } from "./apt-errors.js";
import type { SetupHost } from "./setup-host.js";
import { findOnHostPath } from "./setup-host.js";

const FIRST_BOOT_TIMEOUT_MS = 10 * 60 * 1_000;
/** Automatic updates of a new server take minutes; past this someone has to look. */
const LOCK_WAIT_MS = 10 * 60 * 1_000;
const LOCK_RETRY_MS = 5_000;
/** apt reports a taken lock well within this time, so a longer run means the queue is free. */
const LOCK_REPORT_MS = 2_000;
const UPDATE_TIMEOUT_MS = 10 * 60 * 1_000;
/** Docker's packages are 95 MB: enough for a link of 80 KB/s; apt itself gives up on a silent host. */
const DOWNLOAD_TIMEOUT_MS = 20 * 60 * 1_000;
/** Killing dpkg halfway damages its database, so the limit only covers a hung system. */
const INSTALL_TIMEOUT_MS = 30 * 60 * 1_000;

const APT_ENVIRONMENT: NodeJS.ProcessEnv = {
  DEBIAN_FRONTEND: "noninteractive",
  // Failures are recognised by apt's own English phrases.
  LC_ALL: "C",
  // needrestart only lists services that run on replaced libraries. Restarting them is the owner's call:
  // the person agreed to install a program, not to restart their sites and databases.
  NEEDRESTART_MODE: "l",
  PATH: SAFE_HOST_PATH,
};
const APT_OPTIONS = ["-q", "-o", "DPkg::Lock::Timeout=0"] as const;
/** Settings files left by an earlier installation stay as the owner made them. */
const KEEP_SETTINGS = ["--force-confdef", "--force-confold"] as const;
const INSTALL_OPTIONS = [
  "-y", "--no-remove", "--no-upgrade",
  ...KEEP_SETTINGS.flatMap((option) => ["-o", `Dpkg::Options::=${option}`]),
] as const;

export interface AptDeps {
  readonly host: Pick<SetupHost, "isExecutable" | "now" | "sleep">;
  readonly log: InstallLog;
  readonly run: HostCommandRunner;
  readonly step: StepHandle;
}

export interface AptClient {
  readonly download: (packages: readonly string[], detail: string) => Promise<void>;
  /** A lost connection in the middle of an installation leaves packages that nothing can go past. */
  readonly finishInterrupted: () => Promise<void>;
  readonly install: (packages: readonly string[], detail: string) => Promise<void>;
  /** Refreshes all lists, or strictly the one of a single source file. */
  readonly refreshLists: (detail: string, sourceFile?: string) => Promise<void>;
  /** A new server is still being set up by its hoster and would hold apt's locks. */
  readonly waitForFirstBoot: () => Promise<void>;
}

interface PackageCommand {
  readonly args: readonly string[];
  readonly command: "apt-get" | "dpkg";
  readonly timeoutMs: number;
}

export function createAptClient({ host, log, run, step }: AptDeps): AptClient {
  const execute = (input: PackageCommand): Promise<Buffer> => run({ ...input, env: APT_ENVIRONMENT });
  const apt = (args: readonly string[], timeoutMs: number): PackageCommand =>
    ({ args: [...APT_OPTIONS, ...args], command: "apt-get", timeoutMs });

  /** After a refusal the screen says "waiting"; the work is named again once it gets past the locks. */
  const repeat = async (input: PackageCommand, detail: string): Promise<void> => {
    let running = true;
    void host.sleep(LOCK_REPORT_MS).then(() => {
      if (running) step.update(detail);
    });
    try {
      await execute(input);
    } finally {
      running = false;
    }
  };

  const runQueued = async (input: PackageCommand, detail: string): Promise<void> => {
    const { args, command } = input;
    step.update(detail);
    const deadline = host.now() + LOCK_WAIT_MS;
    for (let waiting = false; ; waiting = true) {
      try {
        if (waiting) await repeat(input, detail);
        else await execute(input);
        return;
      } catch (error) {
        // Anything else is a cancelled installation, not an answer of the command.
        if (!(error instanceof HostCommandError)) throw error;
        const failure = classifyAptFailure(error);
        if (failure.kind !== "locked" || host.now() >= deadline) {
          log.write("APT_COMMAND_FAILED", { args, command, error, kind: failure.kind, line: failure.line });
          throw new AptError(failure, error, failure.kind === "conflict" ? await conflictingPackages(input) : []);
        }
        if (!waiting) log.write("APT_LOCK_WAIT", { args, command, line: failure.line });
        step.update(
          `сервер сейчас сам ставит обновления${failure.lockHolder === null ? "" : ` (${failure.lockHolder})`}, ждём своей очереди`,
        );
        await host.sleep(LOCK_RETRY_MS);
      }
    }
  };

  /** apt refuses without naming the packages in the way; a dry run that may remove them does. */
  const conflictingPackages = async ({ args, command }: PackageCommand): Promise<string[]> => {
    try {
      const plan = await execute({
        args: ["--simulate", ...args.filter((argument) => argument !== "--no-remove" && argument !== "--download-only")],
        command,
        timeoutMs: UPDATE_TIMEOUT_MS,
      });
      return [...plan.toString("utf8").matchAll(/^Remv (\S+)/gmu)].map((match) => match[1]!);
    } catch (error) {
      if (!(error instanceof HostCommandError)) throw error;
      // No plan exists at all, for example with packages on hold: the refusal is explained without names.
      log.write("APT_CONFLICT_PLAN_FAILED", { error });
      return [];
    }
  };

  return {
    download: (packages, detail) =>
      runQueued(apt(["install", ...INSTALL_OPTIONS, "--download-only", ...packages], DOWNLOAD_TIMEOUT_MS), detail),
    finishInterrupted: () => runQueued(
      { args: [...KEEP_SETTINGS, "--configure", "-a"], command: "dpkg", timeoutMs: INSTALL_TIMEOUT_MS },
      "проверяем, не оборвалась ли прошлая установка программ",
    ),
    install: (packages, detail) =>
      runQueued(apt(["install", ...INSTALL_OPTIONS, ...packages], INSTALL_TIMEOUT_MS), detail),
    refreshLists: (detail, sourceFile) => runQueued(
      apt(sourceFile === undefined ? ["update"] : [
        "update",
        "-o", `Dir::Etc::sourcelist=${sourceFile}`, "-o", "Dir::Etc::sourceparts=/dev/null",
        // Lists of the other sources stay: the packages Docker depends on come from them.
        "-o", "APT::Get::List-Cleanup=0",
        // apt otherwise reports success when a host did not answer.
        "-o", "APT::Update::Error-Mode=any",
      ], UPDATE_TIMEOUT_MS),
      detail,
    ),
    waitForFirstBoot: async () => {
      if (!await findOnHostPath(host, "cloud-init")) return;
      step.update("ждём, пока сервер закончит первую настройку после создания");
      try {
        await run({ args: ["status", "--wait"], command: "cloud-init", timeoutMs: FIRST_BOOT_TIMEOUT_MS });
      } catch (error) {
        if (!(error instanceof HostCommandError)) throw error;
        // Its own failures do not matter here: either way it is over, or apt's locks will show it is not.
        log.write("CLOUD_INIT_NOT_CLEAN", { error });
      }
    },
  };
}
