/**
 * Tests of the program's own update.
 *
 * Constructs covered:
 * - `ensureCliMatchesRelease`: when the program changes itself, when it must not, and that a failure
 *   never costs the person the command they asked for.
 * - The server adapters on real files and a real child process: reading the installed version,
 *   download with its checksum, replacement, hand-over with exit codes and signals.
 */
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InstallerOutput, ProgressReporter } from "./contracts.js";
import { InstallerError } from "./errors.js";
import {
  CLI_PROGRAM_PATH,
  CLI_RECORD_PATH,
  createHandOver,
  createProgramDownload,
  createProgramReplacement,
  ensureCliMatchesRelease,
  readInstalledReleaseVersion,
  worksWithInstalledRelease,
  type SelfUpdateDependencies,
} from "./self-update.js";

const PROGRAM = Buffer.from("#!/bin/sh\necho new program\n");
const PROGRAM_SHA256 = createHash("sha256").update(PROGRAM).digest("hex");
const VERSION = "1.4.0";

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "osinara-self-update-test-"));
});
afterEach(async () => {
  await rm(directory, { force: true, recursive: true });
});

function createOutput() {
  return {
    failure: vi.fn<InstallerOutput["failure"]>(),
    heading: vi.fn<InstallerOutput["heading"]>(),
    info: vi.fn<InstallerOutput["info"]>(),
    success: vi.fn<InstallerOutput["success"]>(),
    warning: vi.fn<InstallerOutput["warning"]>(),
  };
}

const progress: ProgressReporter = { step: async (_title, run) => await run({ update: () => undefined }) };

async function failureOf(promise: Promise<unknown>): Promise<InstallerError> {
  const error: unknown = await promise.then(() => null, (reason: unknown) => reason);
  if (!(error instanceof InstallerError)) throw new Error(`Expected an InstallerError, got ${String(error)}`);
  return error;
}

function setup(overrides: Partial<SelfUpdateDependencies> = {}) {
  const calls: string[] = [];
  const log = { path: "/log", redact: vi.fn(), write: vi.fn() };
  const output = createOutput();
  const dependencies: SelfUpdateDependencies = {
    download: async (version) => {
      calls.push(`download ${version}`);
      return { path: "/new", sha256: PROGRAM_SHA256, version };
    },
    embeddedVersion: "1.3.0",
    handedOver: false,
    log,
    output,
    readInstalledReleaseVersion: async () => VERSION,
    reexec: async () => {
      calls.push("reexec");
      return 3;
    },
    replace: async ({ version }) => {
      calls.push(`replace ${version}`);
    },
    ...overrides,
  };
  return { calls, dependencies, log, output };
}

describe("ensureCliMatchesRelease", () => {
  it("replaces an outdated program and lets the new one do the command", async () => {
    const { calls, dependencies, output } = setup();
    await expect(ensureCliMatchesRelease(dependencies)).resolves.toEqual({ exitCode: 3, kind: "handed-over" });
    expect(calls).toEqual([`download ${VERSION}`, `replace ${VERSION}`, "reexec"]);
    expect(output.warning).not.toHaveBeenCalled();
  });

  it.each([
    ["the versions match", { embeddedVersion: VERSION }],
    ["Osinara is not installed", { readInstalledReleaseVersion: async () => null }],
  ])("does nothing and stays silent when %s", async (_name, overrides) => {
    const { calls, dependencies, log, output } = setup(overrides);
    await expect(ensureCliMatchesRelease(dependencies)).resolves.toEqual({ kind: "continue" });
    expect(calls).toEqual([]);
    expect(output.warning).not.toHaveBeenCalled();
    expect(log.write).not.toHaveBeenCalled();
  });

  it("follows the server forward and never moves back to an older program", async () => {
    const part = fc.integer({ max: 1_200, min: 0 });
    const weight = (version: string): number => {
      const [major = 0, minor = 0, patch = 0] = version.split(".").map(Number);
      return major * 1e8 + minor * 1e4 + patch;
    };
    await fc.assert(fc.asyncProperty(fc.tuple(part, part, part), async (parts) => {
      const installed = parts.join(".");
      const { calls, dependencies } = setup({ readInstalledReleaseVersion: async () => installed });
      await ensureCliMatchesRelease(dependencies);
      const follows = weight(installed) > weight(dependencies.embeddedVersion);
      expect(calls[0]).toBe(follows ? `download ${installed}` : undefined);
    }), {
      examples: [[[0, 90, 0]], [[0, 90, 100]], [[0, 100, 0]], [[1, 3, 0]], [[1, 2, 9]]],
    });
  });

  it("does not start itself again when the new program still differs", async () => {
    const { calls, dependencies, log, output } = setup({ handedOver: true });
    await expect(ensureCliMatchesRelease(dependencies)).resolves.toEqual({ kind: "continue" });
    expect(calls).toEqual([]);
    expect(output.warning).toHaveBeenCalledOnce();
    expect(log.write).toHaveBeenCalled();
  });

  it.each(["download", "replace", "reexec"] as const)(
    "warns, logs the cause and continues with the current program when %s fails",
    async (step) => {
      const error = new InstallerError("OSINARA_TEST", "GitHub не отвечает", { cause: new Error("ECONNRESET") });
      const { dependencies, log, output } = setup({ [step]: async () => { throw error; } });

      await expect(ensureCliMatchesRelease(dependencies)).resolves.toEqual({ kind: "continue" });

      expect(output.warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("GitHub не отвечает"));
      expect(output.warning.mock.calls[0]?.[0]).not.toContain("ECONNRESET");
      expect(log.write).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ error }));
    },
  );

  it("leaves a damaged installation to the command, which explains it", async () => {
    const error = new Error("current is not a symbolic link");
    const { calls, dependencies, log, output } = setup({ readInstalledReleaseVersion: async () => { throw error; } });
    await expect(ensureCliMatchesRelease(dependencies)).resolves.toEqual({ kind: "continue" });
    expect(calls).toEqual([]);
    expect(output.warning).not.toHaveBeenCalled();
    expect(log.write).toHaveBeenCalledWith(expect.any(String), { error });
  });
});

describe("worksWithInstalledRelease", () => {
  it.each([["status"], ["doctor", "--json"], ["--json", "logs", "20"], ["restart"], ["config"], ["owner-bootstrap"]])(
    "is true for %s %s",
    (...argv) => expect(worksWithInstalledRelease(argv)).toBe(true),
  );

  it.each([[["install"]], [[]], [["help"]], [["status", "--help"]], [["version"]], [["destroy"]]])(
    "is false for %j",
    (argv: readonly string[]) => expect(worksWithInstalledRelease(argv)).toBe(false),
  );
});

describe("readInstalledReleaseVersion", () => {
  const link = () => join(directory, "current");
  const releases = () => join(directory, "releases");

  it("reads the version of the running release, also from a manifest of the future", async () => {
    const release = join(releases(), `v${VERSION}`);
    await mkdir(release, { recursive: true });
    await writeFile(join(release, "osinara-deployment.json"), JSON.stringify({ schemaVersion: 9, version: VERSION }));
    await symlink(release, link());
    await expect(readInstalledReleaseVersion(link(), releases())).resolves.toBe(VERSION);

    await writeFile(join(release, "osinara-deployment.json"), JSON.stringify({ version: "../../evil" }));
    await expect(readInstalledReleaseVersion(link(), releases())).rejects.toThrow();
  });

  it("answers null when Osinara is not installed", async () => {
    await expect(readInstalledReleaseVersion(link(), releases())).resolves.toBeNull();
  });

  // Root reads everything, so only an ordinary user can see this refusal.
  it.skipIf(process.getuid?.() === 0)("leaves missing rights to the command, which explains them", async () => {
    const closed = join(directory, "closed");
    await mkdir(closed, { mode: 0o000 });
    await expect(readInstalledReleaseVersion(join(closed, "current"), releases())).resolves.toBeNull();
  });
});

/** GitHub with the two files of one release; `body` replaces what the program's address answers. */
function gitHub(options: {
  readonly body?: (signal: AbortSignal) => Response;
  readonly checksum?: string;
} = {}): typeof globalThis.fetch {
  const base = `https://github.com/nyxandro/osinara/releases/download/v${VERSION}`;
  return async (input, init) => {
    if (input === `${base}/osinara-linux-x64.sha256`) {
      return new Response(options.checksum ?? `${PROGRAM_SHA256}  osinara-linux-x64\n`);
    }
    if (input !== `${base}/osinara-linux-x64`) return new Response("Not Found", { status: 404 });
    return options.body?.(init!.signal!)
      ?? new Response(PROGRAM, { headers: { "content-length": String(PROGRAM.byteLength) } });
  };
}

describe("createProgramDownload", () => {
  const download = (fetch: typeof globalThis.fetch, version = VERSION) =>
    createProgramDownload({ directory, fetch, progress, stallMs: 50 })(version);

  it("saves the verified program beside its target, ready to run, instead of an abandoned copy", async () => {
    await writeFile(join(directory, ".osinara.abandoned"), "half of a program");
    await writeFile(join(directory, "osinara"), "old");
    const program = await download(gitHub());
    expect(program).toMatchObject({ sha256: PROGRAM_SHA256, version: VERSION });
    expect(await readFile(program.path)).toEqual(PROGRAM);
    expect((await stat(program.path)).mode & 0o777).toBe(0o755);
    expect((await readdir(directory)).sort()).toEqual([basename(program.path), "osinara"]);
  });

  it.each([
    ["does not match its checksum", gitHub({ checksum: `${"0".repeat(64)}  osinara-linux-x64\n` }), VERSION,
      "OSINARA_CLI_UPDATE_CHECKSUM_MISMATCH"],
    ["has a checksum file of another kind", gitHub({ checksum: "<html>" }), VERSION, "OSINARA_CLI_UPDATE_DOWNLOAD_FAILED"],
    ["is not on GitHub", gitHub(), "7.7.7", "OSINARA_CLI_UPDATE_DOWNLOAD_FAILED"],
    ["breaks off", gitHub({
      body: () => new Response(new ReadableStream({
        start: (controller) => {
          controller.enqueue(PROGRAM.subarray(0, 5));
          controller.error(new Error("ECONNRESET"));
        },
      })),
    }), VERSION, "OSINARA_CLI_UPDATE_DOWNLOAD_FAILED"],
    ["stops arriving", gitHub({
      body: (signal) => new Response(new ReadableStream({
        start: (controller) => {
          controller.enqueue(PROGRAM.subarray(0, 5));
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      })),
    }), VERSION, "OSINARA_CLI_UPDATE_STALLED"],
  ])("refuses a program that %s and leaves no file", async (_name, fetch, version, code) => {
    expect((await failureOf(download(fetch, version))).code).toBe(code);
    expect(await readdir(directory)).toEqual([]);
  });

  it("does not hurry a slow download that keeps moving", async () => {
    let sent = 0;
    const slow = gitHub({
      body: (signal) => new Response(new ReadableStream({
        pull: async (controller) => {
          await new Promise((wake) => setTimeout(wake, 20));
          if (signal.aborted) return controller.error(signal.reason);
          controller.enqueue(PROGRAM.subarray(sent, sent + 4));
          sent += 4;
          if (sent >= PROGRAM.byteLength) controller.close();
        },
      })),
    });
    expect(await readFile((await download(slow)).path)).toEqual(PROGRAM);
  });
});

describe("createProgramReplacement", () => {
  it("replaces the program and records it the way install.sh reads it", async () => {
    const programPath = join(directory, "osinara");
    const recordPath = join(directory, "lib/osinara/cli-release");
    const path = join(directory, "new");
    await writeFile(programPath, "old");
    await writeFile(path, PROGRAM, { mode: 0o755 });

    await createProgramReplacement({ programPath, recordPath })({ path, sha256: PROGRAM_SHA256, version: VERSION });

    expect(await readFile(programPath)).toEqual(PROGRAM);
    expect((await stat(programPath)).mode & 0o777).toBe(0o755);
    expect(await readFile(recordPath, "utf8")).toBe(`${VERSION} ${PROGRAM_SHA256}\n`);
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("keeps the old program when the record cannot be written", async () => {
    const programPath = join(directory, "osinara");
    const path = join(directory, "new");
    await writeFile(programPath, "old");
    await writeFile(path, PROGRAM);
    await writeFile(join(directory, "file"), "");

    const failure = await failureOf(createProgramReplacement({
      programPath,
      recordPath: join(directory, "file/cli-release"),
    })({ path, sha256: PROGRAM_SHA256, version: VERSION }));

    expect(failure.code).toBe("OSINARA_CLI_UPDATE_REPLACE_FAILED");
    expect(await readFile(programPath, "utf8")).toBe("old");
    await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("shares its paths with install.sh", async () => {
    const bootstrap = await readFile(resolve("scripts/provider-installer/bootstrap.sh"), "utf8");
    expect(bootstrap).toContain(`\nPROGRAM_PATH='${CLI_PROGRAM_PATH}'\n`);
    expect(bootstrap).toContain(`\nRECORD_PATH='${CLI_RECORD_PATH}'\n`);
  });
});

describe("createHandOver", () => {
  const script = async (body: string): Promise<string> => {
    const path = join(directory, "program");
    await writeFile(path, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    return path;
  };
  const handOver = (programPath: string, signals = new EventEmitter()) => createHandOver({
    argv: ["logs", "20 30"],
    env: { PATH: process.env.PATH, RESULT: join(directory, "result") },
    programPath,
    signals,
  });

  it("runs the same command once more, marked against a loop, and returns its exit code", async () => {
    const path = await script('printf "%s|" "$@" "$OSINARA_CLI_HANDED_OVER" >"$RESULT"; exit 5');
    await expect(handOver(path)()).resolves.toBe(5);
    expect(await readFile(join(directory, "result"), "utf8")).toBe("logs|20 30|1|");
  });

  it("reports a program ended by a signal the way a shell does", async () => {
    await expect(handOver(await script("kill -KILL $$"))()).resolves.toBe(137);
  });

  it("passes a request to stop on and waits for the program's own ending", async () => {
    const signals = new EventEmitter();
    const path = await script('trap "exit 9" TERM; echo ready >"$RESULT"; while :; do sleep 0.05; done');
    const ended = handOver(path, signals)();
    await expect.poll(async () => await readFile(join(directory, "result"), "utf8").catch(() => "")).toBe("ready\n");
    signals.emit("SIGINT");
    signals.emit("SIGTERM");
    await expect(ended).resolves.toBe(9);
    expect(signals.eventNames()).toEqual([]);
  });

  it("rejects when the program could not be started at all", async () => {
    const failure = await failureOf(handOver(join(directory, "absent"))());
    expect(failure.code).toBe("OSINARA_CLI_UPDATE_START_FAILED");
  });
});
