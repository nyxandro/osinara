/**
 * Self-updating deployment controller installation tests.
 *
 * Constructs covered:
 * - `findMissingHostCommands`: the controller's host tools are checked before any host change.
 * - `ensureUpdaterFromImage`: controller, launcher, version link, and units come only from the
 *   release app image and land with the modes the launcher verifies; repeating it changes nothing,
 *   repairs damage, and finishes what a kill at any change left.
 * - Units of somebody else are never overwritten; units of an earlier attempt are.
 * - `enableUpdater` / `removeUpdater`: the systemd side of finishing and of starting over.
 * - `assertUpdaterActive`: `osinara doctor` reports a stopped update timer.
 */
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { HostCommandRunner } from "./contracts.js";
import { BIN_DIR, CONTROLLER_ROOT, INSTALL_STATE_DIR, LAUNCHER_PATH } from "./host-layout.js";
import { createFakeServer, type FakeServer } from "./state/fake-server.test-support.js";
import {
  assertUpdaterActive,
  enableUpdater,
  ensureUpdaterFromImage,
  findMissingHostCommands,
  removeUpdater,
} from "./updater-installation.js";

const APP_IMAGE = `ghcr.io/nyxandro/osinara-app@sha256:${"a".repeat(64)}`;
const CONTROLLER_FILES: Record<string, string> = {
  "common.sh": "#!/bin/bash\n",
  "launcher.sh": "#!/bin/bash\n# launcher\n",
  "main.sh": "#!/bin/bash\n# main\n",
};
const UNIT_FILES: Record<string, string> = {
  "osinara-deploy.service": "[Service]\nExecStart=/opt/osinara/bin/production-deploy.sh\n",
  "osinara-deploy.timer": "[Timer]\nOnUnitActiveSec=1min\nUnit=osinara-deploy.service\n",
};
const STARTED_AT = new Date(Date.now() - 60_000);
const BEFORE_START = new Date(STARTED_AT.getTime() - 60_000);
const temporaryDirectories: string[] = [];
let server: FakeServer;
let controllerRoot: string;
let service: string;
let timer: string;

function temporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function writeTree(directory: string, files: Record<string, string>): void {
  mkdirSync(directory, { recursive: true });
  for (const [name, source] of Object.entries(files)) writeFileSync(join(directory, name), source, "utf8");
}

/** The `/app/deploy` tree the app image carries, as `tar -c` streams it. */
function imageTree(change?: (root: string) => void): Buffer {
  const root = temporaryDirectory("osinara-updater-image-");
  writeTree(join(root, "controller"), CONTROLLER_FILES);
  writeTree(join(root, "systemd"), UNIT_FILES);
  change?.(root);
  const archive = spawnSync("tar", ["-c", "-C", root, "."]);
  if (archive.status !== 0) throw new Error(archive.stderr.toString("utf8"));
  return archive.stdout;
}

async function ensure(archive: Buffer, releaseVersion = "0.41.0"): Promise<void> {
  server.imageArchive = archive;
  await ensureUpdaterFromImage({
    appImage: APP_IMAGE, host: server.host, installationStartedAt: STARTED_AT, releaseVersion, run: server.run,
  });
}

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

beforeEach(() => {
  server = createFakeServer();
  mkdirSync(server.path(INSTALL_STATE_DIR), { recursive: true });
  controllerRoot = server.path(CONTROLLER_ROOT);
  service = join(server.host.paths.systemdDir, "osinara-deploy.service");
  timer = join(server.host.paths.systemdDir, "osinara-deploy.timer");
});

afterEach(() => {
  server.dispose();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { force: true, recursive: true });
  }
});

describe("updater host prerequisites", () => {
  it("names every controller tool the host cannot execute", async () => {
    const first = temporaryDirectory("osinara-updater-path-a-");
    const second = temporaryDirectory("osinara-updater-path-b-");
    writeFileSync(join(first, "docker"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(second, "flock"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(second, "jq"), "not executable\n", { mode: 0o644 });

    await expect(findMissingHostCommands([first, second], ["docker", "flock", "jq", "systemctl"]))
      .resolves.toEqual(["jq", "systemctl"]);
  });
});

/** Everything the launcher and systemd look at. */
function expectWorkingUpdater(releaseVersion = "0.41.0"): void {
  const versionDir = join(controllerRoot, `v${releaseVersion}`);
  expect(readlinkSync(join(controllerRoot, "current"))).toBe(`v${releaseVersion}`);
  expect(readdirSync(versionDir).sort()).toEqual(Object.keys(CONTROLLER_FILES));
  for (const [name, source] of Object.entries(CONTROLLER_FILES)) {
    expect(readFileSync(join(versionDir, name), "utf8")).toBe(source);
    expect(mode(join(versionDir, name))).toBe(0o640);
  }
  expect(readFileSync(server.path(LAUNCHER_PATH), "utf8")).toBe(CONTROLLER_FILES["launcher.sh"]);
  for (const path of [server.path(BIN_DIR), controllerRoot, versionDir, server.path(LAUNCHER_PATH)]) {
    expect(mode(path)).toBe(0o750);
  }
  expect(readFileSync(service, "utf8")).toBe(UNIT_FILES["osinara-deploy.service"]);
  expect(readFileSync(timer, "utf8")).toBe(UNIT_FILES["osinara-deploy.timer"]);
  expect(mode(service)).toBe(0o644);
  expect(mode(timer)).toBe(0o644);
  expect(readdirSync(server.path(INSTALL_STATE_DIR))).toEqual([]);
}

describe("updater installation", () => {
  it("installs the controller the release image carries and the units that start it", async () => {
    await ensure(imageTree());

    expectWorkingUpdater();
    expect(server.calls[0]).toBe(
      `docker run --rm --network none --entrypoint /bin/tar ${APP_IMAGE} -c -C /app/deploy .`,
    );
    expect(server.calls.at(-1)).toBe("systemctl daemon-reload");
  });

  it("finishes on the next run after a kill at any change, and never shows a partial controller", async () => {
    const archive = imageTree();

    await server.killEverywhere({
      arrange: () => {
        for (const path of [server.path(BIN_DIR), service, timer]) rmSync(path, { force: true, recursive: true });
      },
      check: async () => {
        if (existsSync(join(controllerRoot, "current"))) {
          expect(readFileSync(join(controllerRoot, "current/main.sh"), "utf8")).toBe(CONTROLLER_FILES["main.sh"]);
        }
        if (existsSync(service)) expect(existsSync(server.path(LAUNCHER_PATH))).toBe(true);
        await ensure(archive);
        expectWorkingUpdater();
      },
      operation: () => ensure(archive),
    });
  });

  it("changes nothing that is already right, but asks systemd to read the units again", async () => {
    await ensure(imageTree());
    const before = [service, timer, server.path(LAUNCHER_PATH), join(controllerRoot, "v0.41.0/main.sh")]
      .map((path) => lstatSync(path).ino);
    server.calls.length = 0;

    await ensure(imageTree());

    expect([service, timer, server.path(LAUNCHER_PATH), join(controllerRoot, "v0.41.0/main.sh")]
      .map((path) => lstatSync(path).ino)).toEqual(before);
    expect(server.calls.at(-1)).toBe("systemctl daemon-reload");
  });

  it.each([
    ["a module emptied by a power loss", () => writeFileSync(join(controllerRoot, "v0.41.0/main.sh"), "")],
    ["a missing module", () => rmSync(join(controllerRoot, "v0.41.0/common.sh"))],
    ["an extra module", () => writeFileSync(join(controllerRoot, "v0.41.0/old.sh"), "")],
    ["a wrong mode", () => chmodSync(server.path(LAUNCHER_PATH), 0o777)],
    ["an emptied unit", () => writeFileSync(timer, "")],
    ["a missing version link", () => rmSync(join(controllerRoot, "current"))],
  ])("repairs %s", async (_case, damage) => {
    await ensure(imageTree());
    damage();

    await ensure(imageTree());

    expectWorkingUpdater();
  });

  it("switches to the controller of a newer release in an unfinished installation", async () => {
    await ensure(imageTree((root) => writeFileSync(join(root, "systemd/osinara-deploy.timer"), "[Timer]\n# old\n")));

    await ensure(imageTree(), "0.42.0");

    expectWorkingUpdater("0.42.0");
  });

  it.each([
    ["an unexpected controller file", (root: string) => writeFileSync(join(root, "controller/notes.txt"), "x")],
    ["a controller file that is not a shell module", (root: string) => writeFileSync(join(root, "controller/graph.jq"), ".\n")],
    ["a nested controller directory", (root: string) => writeTree(join(root, "controller/lib"), { "x.sh": "" })],
    ["a link instead of a module", (root: string) => symlinkSync("/etc/passwd", join(root, "controller/link.sh"))],
    ["no main.sh", (root: string) => rmSync(join(root, "controller/main.sh"))],
    ["an empty main.sh", (root: string) => writeFileSync(join(root, "controller/main.sh"), "")],
    ["an extra unit", (root: string) => writeFileSync(join(root, "systemd/other.timer"), "")],
    ["no timer unit", (root: string) => rmSync(join(root, "systemd/osinara-deploy.timer"))],
    ["an unexpected top-level entry", (root: string) => writeTree(join(root, "extra"), {})],
    ["a module that is not valid shell", (root: string) => writeFileSync(join(root, "controller/common.sh"), "if then fi\n")],
  ])("refuses a release image whose deploy tree has %s", async (_case, change) => {
    await expect(ensure(imageTree(change))).rejects.toMatchObject({
      code: "OSINARA_INSTALL_UPDATER_INVALID", hint: expect.any(String),
    });

    expect(existsSync(controllerRoot)).toBe(false);
    expect(existsSync(service)).toBe(false);
  });

  it("installs the controller and units this repository ships", async () => {
    const projectRoot = new URL("../../", import.meta.url).pathname;
    const repositoryTree = temporaryDirectory("osinara-updater-repository-");
    for (const [from, to] of [["scripts/production-deploy", "controller"], ["infra/systemd", "systemd"]] as const) {
      const copy = spawnSync("cp", ["-R", join(projectRoot, from), join(repositoryTree, to)]);
      if (copy.status !== 0) throw new Error(copy.stderr.toString("utf8"));
    }

    await ensure(spawnSync("tar", ["-c", "-C", repositoryTree, "."]).stdout);

    expect(readFileSync(server.path(LAUNCHER_PATH), "utf8")).toBe(
      readFileSync(join(projectRoot, "scripts/production-deploy/launcher.sh"), "utf8"),
    );
    expect(existsSync(join(controllerRoot, "v0.41.0", "self-update.sh"))).toBe(true);
  });
});

describe("units that were there before the installation", () => {
  it.each([
    ["with other content", () => {
      writeFileSync(timer, "operator unit\n");
      utimesSync(timer, BEFORE_START, BEFORE_START);
    }],
    ["masked by the administrator", () => symlinkSync("/dev/null", timer)],
  ])("are not overwritten: %s", async (_case, arrange) => {
    arrange();

    await expect(ensure(imageTree())).rejects.toMatchObject({
      code: "OSINARA_INSTALL_UNIT_FOREIGN", hint: expect.stringContaining(`rm ${timer}`),
    });

    expect(existsSync(controllerRoot)).toBe(false);
    expect(existsSync(service)).toBe(false);
  });

  it("are ours when the content is the same", async () => {
    writeFileSync(timer, UNIT_FILES["osinara-deploy.timer"]!);
    utimesSync(timer, BEFORE_START, BEFORE_START);

    await ensure(imageTree());

    expectWorkingUpdater();
  });
});

describe("systemd side", () => {
  it("starts the minute timer", async () => {
    await ensure(imageTree());

    await enableUpdater(server.run);

    expect(server.timerEnabled).toBe(true);
  });

  it("explains a timer that systemd does not start", async () => {
    await expect(enableUpdater(server.run)).rejects.toMatchObject({
      code: "OSINARA_INSTALL_UPDATER_ENABLE_FAILED", hint: expect.any(String),
    });
  });

  it("stops the update program and removes only its own units", async () => {
    const unrelated = join(server.host.paths.systemdDir, "unrelated.service");
    writeFileSync(unrelated, "y");
    await ensure(imageTree());
    await enableUpdater(server.run);
    writeFileSync(service, "[Service]\nExecStart=/usr/local/bin/mine\n");
    writeFileSync(`${timer}.installing`, "cut");

    await removeUpdater(server.host, server.run);

    expect(server.timerEnabled).toBe(false);
    expect(readdirSync(server.host.paths.systemdDir).sort()).toEqual(["osinara-deploy.service", "unrelated.service"]);
    await expect(removeUpdater(server.host, server.run)).resolves.toBeUndefined();
  });

  it("lets doctor report a stopped update timer with a next step", async () => {
    const stopped: HostCommandRunner = async () => {
      throw new Error("inactive");
    };

    await expect(assertUpdaterActive(async () => Buffer.alloc(0))).resolves.toBeUndefined();
    await expect(assertUpdaterActive(stopped)).rejects.toMatchObject({
      code: "OSINARA_DOCTOR_UPDATER_INACTIVE",
      hint: expect.stringContaining("systemctl enable --now osinara-deploy.timer"),
    });
  });
});
