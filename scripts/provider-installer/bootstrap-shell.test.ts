/**
 * install.sh tests: the rendered script runs in a real terminal on a make-believe server.
 *
 * Constructs covered:
 * - The way from the pasted command to `osinara install` for root and for a sudo user.
 * - Early refusals, interrupted and damaged downloads, repeated runs, versions already installed.
 * - A script cut off anywhere does nothing.
 * - `build-bootstrap.sh`: refuses wrong values and a template that lost its placeholders.
 *
 * Key constructs:
 * - `prepareServer`: a folder that stands for the server. PATH holds only the listed programs, so a
 *   tool the script silently depends on fails the test.
 * - `script(1)` gives the pseudo-terminal, because answers must come from /dev/tty and not from stdin.
 */
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

const SOURCE_DIRECTORY = resolve("scripts/provider-installer");
const VERSION = "0.91.0";
const NEW_PROGRAM = [
  "#!/bin/sh",
  '[ "$1" = --help ] && exit "$TEST_HELP_STATUS"',
  'printf "program %s\\n" "$*" >>"$TEST_EVENTS"',
  '[ -t 0 ] && printf "terminal\\n" >>"$TEST_EVENTS"',
  "IFS= read -r answer",
  'printf "answer %s\\n" "$answer" >>"$TEST_EVENTS"',
  "exit 7",
  "",
].join("\n");
const OTHER_PROGRAM = `${NEW_PROGRAM}# other release\n`;

const REAL_TOOLS = ["bash", "cat", "mkdir", "mktemp", "mv", "rm", "sha256sum", "sort", "stat", "tail", "true"];

/** Both downloaders follow the same plan, one line per call; a call past its end succeeds. */
const DOWNLOADER_BODY = `
have="$(stat -c %s "$out" 2>/dev/null || echo 0)"
calls="$(cat "$TEST_ROOT/calls" 2>/dev/null || echo 0)"
calls=$((calls + 1))
printf '%s' "$calls" >"$TEST_ROOT/calls"
action="$(/usr/bin/sed -n "\${calls}p" "$TEST_ROOT/plan")"
case "$action" in
  '') ;;
  break*) deliver | /usr/bin/head -c "\${action#break }"; exit "$network_error" ;;
  fail*) exit "\${action#fail }" ;;
  garbage) printf 'garbage'; exit 0 ;;
  hang) exec /usr/bin/sleep 20 ;;
esac
deliver
`;
const FAKE_TOOLS: Readonly<Record<string, string>> = {
  curl: `offset=0
network_error=56
while [ "$#" -gt 0 ]; do
  case "$1" in --continue-at) shift; offset="$1" ;; esac
  url="$1"; shift
done
printf 'curl %s from %s\\n' "$url" "$offset" >>"$TEST_EVENTS"
deliver() { tail -c "+$((offset + 1))" "$TEST_ROOT/asset"; }
out=/dev/null
${DOWNLOADER_BODY}`,
  id: 'printf "%s\\n" "$TEST_UID"',
  // Tests run without root, so ownership is only recorded.
  install: `printf 'install %s\\n' "$*" >>"$TEST_EVENTS"
shift 4
exec /usr/bin/install "$@"`,
  sleep: 'printf "sleep\\n" >>"$TEST_EVENTS"',
  sudo: `printf 'sudo %s\\n' "$*" >>"$TEST_EVENTS"
[ "$1" = -n ] && { shift; [ "$TEST_SUDO" = passwordless ] || exit 1; }
[ "$TEST_SUDO" = denied ] && exit 1
exec "$@"`,
  uname: `printf 'uname\\n' >>"$TEST_EVENTS"
[ "$1" = -s ] && printf '%s\\n' "$TEST_SYSTEM" || printf '%s\\n' "$TEST_MACHINE"`,
  wget: `network_error=4
while [ "$#" -gt 0 ]; do
  case "$1" in --output-document=*) out="\${1#*=}" ;; esac
  url="$1"; shift
done
printf 'wget %s from %s\\n' "$url" "$(stat -c %s "$out" 2>/dev/null || echo 0)" >>"$TEST_EVENTS"
deliver() { tail -c "+$(($(stat -c %s "$out" 2>/dev/null || echo 0) + 1))" "$TEST_ROOT/asset"; }
exec >>"$out"
${DOWNLOADER_BODY}`,
};

interface ServerOptions {
  readonly helpStatus?: number;
  readonly machine?: string;
  /** What each download call does: "break N", "fail CODE", "garbage", "hang". */
  readonly plan?: readonly string[];
  readonly sudo?: "denied" | "password" | "passwordless";
  readonly system?: string;
  readonly uid?: number;
  readonly without?: readonly string[];
}

interface RunResult {
  readonly events: readonly string[];
  readonly output: string;
  readonly status: number | null;
}

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { force: true, recursive: true })));
});

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function realPath(tool: string): string {
  const found = ["/usr/bin", "/bin"].map((directory) => join(directory, tool)).find((path) => existsSync(path));
  if (found === undefined) throw new Error(`Test host has no ${tool}`);
  return found;
}

async function temporaryDirectory(): Promise<string> {
  temporaryDirectories.push(await mkdtemp(join(tmpdir(), "osinara-bootstrap-test-")));
  return temporaryDirectories.at(-1)!;
}

function render(output: string, version = VERSION, checksum = sha256(NEW_PROGRAM), directory = SOURCE_DIRECTORY) {
  return spawnSync("bash", [join(directory, "build-bootstrap.sh"), output, version, checksum], { encoding: "utf8" });
}

async function prepareServer(options: ServerOptions = {}) {
  const root = await temporaryDirectory();
  const bin = join(root, "bin");
  const home = join(root, "home");
  const eventsPath = join(root, "events");
  const installScript = join(root, "install.sh");
  const programPath = join(root, "usr/local/bin/osinara");
  const recordPath = join(root, "usr/local/lib/osinara/cli-release");
  await Promise.all([bin, home, join(root, "var/cache")].map((path) => mkdir(path, { recursive: true })));
  await Promise.all([
    writeFile(join(root, "asset"), NEW_PROGRAM),
    writeFile(join(root, "plan"), (options.plan ?? []).map((line) => `${line}\n`).join("")),
    writeFile(eventsPath, ""),
    ...Object.entries(FAKE_TOOLS)
      .filter(([name]) => !options.without?.includes(name))
      .map(([name, body]) => writeFile(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 })),
    ...REAL_TOOLS
      .filter((name) => !options.without?.includes(name))
      .map((name) => symlink(realPath(name), join(bin, name))),
    symlink(realPath("dash"), join(bin, "sh")),
  ]);

  const rendered = render(installScript);
  expect(rendered.status, rendered.stderr).toBe(0);
  // The only difference from the released script: the server's folders live under the test's folder.
  const text = (await readFile(installScript, "utf8")).replaceAll(/'\/(usr\/local|var\/cache)\//gu, `'${root}/$1/`);
  await writeFile(installScript, text);

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    PATH: bin,
    SHELL: realPath("dash"),
    TEST_EVENTS: eventsPath,
    TEST_HELP_STATUS: String(options.helpStatus ?? 0),
    TEST_MACHINE: options.machine ?? "x86_64",
    TEST_ROOT: root,
    TEST_SUDO: options.sudo ?? "password",
    TEST_SYSTEM: options.system ?? "Linux",
    TEST_UID: String(options.uid ?? 0),
  };
  const readEvents = async () => (await readFile(eventsPath, "utf8")).split("\n").filter(Boolean);

  async function collect(
    command: readonly [string, ...string[]],
    typed: string,
    whenRunning?: (send: (text: string) => void) => Promise<void>,
  ): Promise<RunResult> {
    await writeFile(eventsPath, "");
    // A session of its own has no terminal, whatever the test runner was started from.
    const child = spawn(command[0], command.slice(1), { detached: true, env });
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
    child.stdin.on("error", () => undefined);
    child.stdin.write(typed);
    const ended = new Promise<number | null>((resolveStatus, reject) => {
      child.on("error", reject);
      child.on("close", resolveStatus);
    });
    await whenRunning?.((text) => child.stdin.write(text));
    return { status: await ended, events: await readEvents(), output };
  }

  return {
    installOld: async (record: string | null, program = OTHER_PROGRAM) => {
      await mkdir(dirname(programPath), { recursive: true });
      await writeFile(programPath, program, { mode: 0o755 });
      if (record === null) return;
      await mkdir(dirname(recordPath), { recursive: true });
      await writeFile(recordPath, record);
    },
    program: async () => existsSync(programPath) ? await readFile(programPath, "utf8") : null,
    programPath,
    readEvents,
    recordPath,
    root,
    /** What a person does: pastes the command into an open terminal window. */
    paste: async (input: {
      readonly command?: string;
      readonly whenRunning?: (send: (text: string) => void) => Promise<void>;
    } = {}) => await collect(
      [realPath("script"), "-qec", input.command ?? `cat ${installScript} | bash`, "/dev/null"],
      "токен бота\n",
      input.whenRunning,
    ),
    installScript,
    withoutTerminal: async () => await collect([realPath("bash"), installScript], ""),
    env,
  };
}

const downloads = (events: readonly string[]): string[] => events.filter((event) => /^(?:curl|wget) /u.test(event));

describe("install.sh on a new server", () => {
  it("installs the checked program for root and hands it the terminal", async () => {
    const server = await prepareServer();
    const { events, output, status } = await server.paste();

    // 7 is the program's own exit code: the caller sees what happened to the installation.
    expect(status, output).toBe(7);
    expect(events.slice(-3)).toEqual(["program install", "terminal", "answer токен бота"]);
    expect(downloads(events)).toEqual([
      `curl https://github.com/nyxandro/osinara/releases/download/v${VERSION}/osinara-linux-x64 from 0`,
    ]);
    expect(events.filter((event) => event.startsWith("sudo"))).toEqual([]);
    expect(await server.program()).toBe(NEW_PROGRAM);
    expect((await stat(server.programPath)).mode & 0o777).toBe(0o755);
    expect(await readFile(server.recordPath, "utf8")).toBe(`${VERSION} ${sha256(NEW_PROGRAM)}\n`);
    expect(events.filter((event) => event.startsWith("install ")).every((event) => event.includes("-o root -g root")))
      .toBe(true);
    // Neither the download nor the temporary copy stays behind.
    expect(await readdir(join(server.root, "var/cache"))).toEqual([]);
    expect(await readdir(dirname(server.programPath))).toEqual(["osinara"]);
  });

  it("asks a normal user for the sudo password first and downloads without administrator rights", async () => {
    const server = await prepareServer({ uid: 1000 });
    const { events, output, status } = await server.paste();

    expect(status, output).toBe(7);
    expect(events.indexOf("sudo true")).toBeGreaterThan(-1);
    expect(events.indexOf("sudo true")).toBeLessThan(events.findIndex((event) => event.startsWith("curl")));
    expect(events).toContain(`sudo ${server.programPath} install`);
    expect(events.filter((event) => /^sudo (?:curl|bash|sh)/u.test(event))).toEqual([]);
    expect(events.slice(-2)).toEqual(["terminal", "answer токен бота"]);
  });

  it("does not ask for a password a cloud user does not have", async () => {
    const server = await prepareServer({ sudo: "passwordless", uid: 1000 });
    const { events, status } = await server.paste();
    expect(status).toBe(7);
    expect(events).toContain("sudo -n true");
    expect(events).not.toContain("sudo true");
  });

  it("works on a server that has only wget", async () => {
    const server = await prepareServer({ plan: ["break 20"], without: ["curl"] });
    const { events, output, status } = await server.paste();
    expect(status, output).toBe(7);
    expect(downloads(events).map((event) => event.replace(/ .* /u, " … "))).toEqual(["wget … 0", "wget … 20"]);
    expect(await server.program()).toBe(NEW_PROGRAM);
  });
});

describe("install.sh refusals", () => {
  it.each<[string, string, ServerOptions]>([
    ["a Mac", "OSINARA_BOOTSTRAP_SYSTEM_UNSUPPORTED", { machine: "arm64", system: "Darwin" }],
    ["an ARM server", "ARM (aarch64)", { machine: "aarch64" }],
    ["a 32-bit server", "OSINARA_BOOTSTRAP_ARCHITECTURE_UNSUPPORTED", { machine: "i686" }],
    ["a user without sudo on the server", "OSINARA_BOOTSTRAP_ROOT_REQUIRED", { uid: 1000, without: ["sudo"] }],
    ["a user sudo refuses", "OSINARA_BOOTSTRAP_ROOT_REQUIRED", { sudo: "denied", uid: 1000 }],
    ["neither curl nor wget", "OSINARA_BOOTSTRAP_DOWNLOADER_MISSING", { without: ["curl", "wget"] }],
    ["a missing standard tool", "OSINARA_BOOTSTRAP_COMMAND_MISSING", { without: ["sha256sum"] }],
  ])("explains %s and changes nothing", async (_name, explanation, options) => {
    const server = await prepareServer(options);

    const { events, output, status } = await server.paste();

    expect(status).toBeGreaterThan(0);
    expect(output).toContain(explanation);
    expect(output).toContain("Что сделать: ");
    expect(output).not.toContain("OSINARA_BOOTSTRAP_FAILED");
    expect(downloads(events)).toEqual([]);
    expect(await server.program()).toBeNull();
  });

  it("explains that questions need a terminal", async () => {
    const server = await prepareServer();
    const { events, output, status } = await server.withoutTerminal();
    expect(status).toBe(69);
    expect(output).toContain("OSINARA_BOOTSTRAP_TERMINAL_REQUIRED");
    expect(downloads(events)).toEqual([]);
  });

  it("explains that sh is not bash instead of failing on syntax", async () => {
    const server = await prepareServer();
    const { events, output, status } = await server.paste({ command: `cat ${server.installScript} | sh` });
    expect(status).toBe(69);
    expect(output).toContain("OSINARA_BOOTSTRAP_BASH_REQUIRED");
    expect(events).toEqual([]);
  });

  it("refuses the address and checksum the previous install.sh was given", async () => {
    const server = await prepareServer();
    const { events, output, status } = await server.paste({ command: `bash ${server.installScript} https://x y` });
    expect(status).toBe(64);
    expect(output).toContain("OSINARA_BOOTSTRAP_ARGUMENT_INVALID");
    expect(events).toEqual([]);
  });
});

describe("install.sh download", () => {
  it("continues a broken download from the same place for as long as it moves", async () => {
    const server = await prepareServer({ plan: Array.from({ length: 8 }, () => "break 10") });
    const { events, output, status } = await server.paste();
    expect(status, output).toBe(7);
    expect(downloads(events).map((event) => Number(event.split(" ").at(-1))))
      .toEqual([0, 10, 20, 30, 40, 50, 60, 70, 80]);
    expect(await server.program()).toBe(NEW_PROGRAM);
  });

  it("gives up when nothing arrives and lets the next run continue", async () => {
    const server = await prepareServer({ plan: ["break 30", ...Array.from({ length: 4 }, () => "fail 6")] });

    const failed = await server.paste();
    expect(failed.status).toBe(69);
    expect(failed.output).toContain("OSINARA_BOOTSTRAP_DOWNLOAD_FAILED");
    expect(downloads(failed.events)).toHaveLength(5);
    expect(await server.program()).toBeNull();

    const repeated = await server.paste();
    expect(repeated.status, repeated.output).toBe(7);
    expect(downloads(repeated.events).map((event) => event.split(" ").at(-1))).toEqual(["30"]);
  });

  it("starts from zero when the server refuses to continue", async () => {
    const server = await prepareServer({ plan: ["break 30", "fail 22", "fail 22"] });
    const { events, output, status } = await server.paste();
    expect(status, output).toBe(7);
    expect(downloads(events).map((event) => event.split(" ").at(-1))).toEqual(["0", "30", "0", "0"]);
  });

  it("downloads a damaged file once more and never installs one", async () => {
    const repaired = await prepareServer({ plan: ["garbage"] });
    expect((await repaired.paste()).status).toBe(7);
    expect(await repaired.program()).toBe(NEW_PROGRAM);

    const damaged = await prepareServer({ plan: ["garbage", "garbage"] });
    const { events, output, status } = await damaged.paste();
    expect(status).toBe(65);
    expect(output).toContain("OSINARA_BOOTSTRAP_CHECKSUM_MISMATCH");
    expect(events.filter((event) => event.startsWith("program"))).toEqual([]);
    expect(await damaged.program()).toBeNull();
  });

  it.each([["curl", ["wget"], "fail 23"], ["wget", ["curl"], "fail 3"]] as const)(
    "does not repeat a download a full disk stopped: %s",
    async (_tool, without, action) => {
      const server = await prepareServer({ plan: [action], without });
      const { events, output, status } = await server.paste();
      expect(status).toBe(73);
      expect(output).toContain("OSINARA_BOOTSTRAP_DISK_WRITE_FAILED");
      expect(downloads(events)).toHaveLength(1);
    },
  );

  it("tells how to continue after Ctrl+C", async () => {
    const server = await prepareServer({ plan: ["break 30", "hang"] });
    const { output, status } = await server.paste({
      whenRunning: async (send) => {
        await expect.poll(async () => downloads(await server.readEvents()).length, { timeout: 5_000 }).toBe(2);
        send("\u0003");
      },
    });
    expect(status).toBe(130);
    expect(output).toContain("Остановлено");
    expect(output).not.toContain("OSINARA_BOOTSTRAP_");
    expect(await server.program()).toBeNull();
  });
});

describe("install.sh on a server that already has the program", () => {
  it("starts it at once when it is the right one", async () => {
    const server = await prepareServer();
    await server.installOld(null, NEW_PROGRAM);
    const { events, status } = await server.paste();
    expect(status).toBe(7);
    expect(downloads(events)).toEqual([]);
    expect(events.filter((event) => event.startsWith("install "))).toEqual([]);
  });

  it.each([
    ["newer by a double-digit part", "0.100.0", true],
    ["newer major", "1.0.0", true],
    ["older", "0.90.10", false],
  ])("compares versions, not text: %s", async (_name, installedVersion, kept) => {
    const server = await prepareServer();
    await server.installOld(`${installedVersion} ${sha256(OTHER_PROGRAM)}\n`);
    const { events, status } = await server.paste();
    expect(status).toBe(7);
    expect(await server.program()).toBe(kept ? OTHER_PROGRAM : NEW_PROGRAM);
    expect(downloads(events)).toHaveLength(kept ? 0 : 1);
  });

  it.each([
    ["has no record", null],
    ["does not match its record", `9.0.0 ${"0".repeat(64)}\n`],
    ["has an unreadable record", "garbage"],
  ])("replaces a program that %s without starting it", async (_name, record) => {
    const server = await prepareServer();
    const marker = join(server.root, "old-program-started");
    await server.installOld(record, `#!/bin/sh\nprintf x >'${marker}'\n`);
    expect((await server.paste()).status).toBe(7);
    expect(await server.program()).toBe(NEW_PROGRAM);
    expect(existsSync(marker)).toBe(false);
  });

  it("keeps the old program when the new one cannot start on this system", async () => {
    const server = await prepareServer({ helpStatus: 126 });
    const record = `0.90.0 ${sha256(OTHER_PROGRAM)}\n`;
    await server.installOld(record);

    const { output, status } = await server.paste();

    expect(status).toBe(69);
    expect(output).toContain("OSINARA_BOOTSTRAP_PROGRAM_NOT_STARTING");
    expect(await server.program()).toBe(OTHER_PROGRAM);
    expect(await readFile(server.recordPath, "utf8")).toBe(record);
    expect(await readdir(dirname(server.programPath))).toEqual(["osinara"]);
  });
});

describe("install.sh cut off by a broken connection", () => {
  it("does nothing wherever the cut falls", async () => {
    const server = await prepareServer();
    const script = await readFile(server.installScript, "utf8");
    // Without the final line break the script is still complete.
    const lastCut = script.trimEnd().length - 1;
    const run = (length: number) => spawnSync(realPath("bash"), [], {
      encoding: "utf8",
      env: server.env,
      input: script.slice(0, length),
    });

    const lastLines = Array.from({ length: 40 }, (_, index): [number] => [lastCut - index]);
    fc.assert(
      fc.property(fc.integer({ max: lastCut, min: 0 }), (length) => {
        expect(run(length).stdout).toBe("");
      }),
      { examples: lastLines, numRuns: 120 },
    );

    expect(await server.readEvents()).toEqual([]);
    expect(await server.program()).toBeNull();
  });
});

describe("build-bootstrap.sh", () => {
  it.each([
    ["OSINARA_BOOTSTRAP_BUILD_OUTPUT_INVALID", "install.sh", VERSION, "a".repeat(64)],
    ["OSINARA_BOOTSTRAP_BUILD_VERSION_INVALID", "/tmp/unused", "v0.91.0", "a".repeat(64)],
    ["OSINARA_BOOTSTRAP_BUILD_VERSION_INVALID", "/tmp/unused", "0.91.0'; id #", "a".repeat(64)],
    ["OSINARA_BOOTSTRAP_BUILD_SHA256_INVALID", "/tmp/unused", VERSION, "A".repeat(64)],
    ["OSINARA_BOOTSTRAP_BUILD_SHA256_INVALID", "/tmp/unused", VERSION, ""],
  ])("refuses wrong values: %s", (code, output, version, checksum) => {
    const result = render(output, version, checksum);
    expect(result.status).toBe(64);
    expect(result.stderr).toContain(code);
  });

  it.each([
    ["a renamed placeholder", (text: string) => text.replace("@OSINARA_CLI_SHA256@", "@OSINARA_SHA@")],
    ["a line without its placeholder", (text: string) => text.replace(/^PROGRAM_SHA256=.*$/mu, "PROGRAM_SHA256=")],
    ["a placeholder nobody fills", (text: string) => `${text}# @OSINARA_NEW_VALUE@\n`],
  ])("refuses a template with %s", async (_name, damage) => {
    const directory = await temporaryDirectory();
    await copyFile(join(SOURCE_DIRECTORY, "build-bootstrap.sh"), join(directory, "build-bootstrap.sh"));
    const template = await readFile(join(SOURCE_DIRECTORY, "bootstrap.sh"), "utf8");
    await writeFile(join(directory, "bootstrap.sh"), damage(template));
    const output = join(directory, "install.sh");

    const result = render(output, VERSION, "a".repeat(64), directory);

    expect(result.status).toBe(65);
    expect(result.stderr).toContain("OSINARA_BOOTSTRAP_BUILD_TEMPLATE_INVALID");
    expect(existsSync(output)).toBe(false);
  });
});
