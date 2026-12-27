/**
 * Installation tree tests.
 *
 * Constructs covered:
 * - `stageInstallation`: the layout and modes the release controller checks; a kill at any change
 *   leaves no half-written `/opt/osinara`, and the next run succeeds.
 * - `restageRelease`: a newer release in an unfinished installation, safe to kill anywhere; secrets
 *   stay byte for byte, an older release is refused.
 */
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  CURRENT_LINK,
  ENV_PATH,
  INSTALL_STATE_DIR,
  INSTALL_STATE_PATH,
  MODEL_CONFIG_PATH,
  RELEASE_ENV_PATH,
  releaseDirectory,
  RELEASES_DIR,
  resolveCurrentRelease,
  TLS_COMPOSE_PATH,
  TLS_ENV_PATH,
  TLS_ROUTE_PATH,
} from "../host-layout.js";
import { createFakeServer, type FakeServer } from "./fake-server.test-support.js";
import { installationState } from "./installation.test-support.js";
import { readInstallationState } from "./installation-state.js";
import { restageRelease, stageInstallation, type ReleaseFiles, type TlsFile } from "./stage-directory.js";

const SECRETS = "POSTGRES_PASSWORD='p'\n";
const staged = installationState({ phase: "staged" });
let server: FakeServer;

beforeEach(() => {
  server = createFakeServer();
});

afterEach(() => server.dispose());

function release(version = "0.91.0"): ReleaseFiles {
  return {
    compose: Buffer.from(`# compose ${version}\n`),
    environment: Buffer.from(`OSINARA_APP_IMAGE=${version}\n`),
    manifest: Buffer.from(`{"version":"${version}"}\n`),
    version,
  };
}

const tlsFiles: readonly TlsFile[] = [
  { bytes: Buffer.from("OSINARA_HOSTNAME=bot.example.com\n"), mode: 0o600, path: ".env" },
  { bytes: Buffer.from("name: osinara-tls\n"), mode: 0o644, path: "compose.yaml" },
  { bytes: Buffer.from("http: {}\n"), mode: 0o644, path: "dynamic/osinara.yaml" },
];

async function stage(): Promise<void> {
  await stageInstallation({
    environment: Buffer.from(SECRETS), host: server.host, modelConfig: Buffer.from("{}\n"),
    release: release(), state: staged, tlsFiles,
  });
}

function read(path: string): string {
  return readFileSync(server.path(path), "utf8");
}

function mode(path: string): string {
  return (statSync(server.path(path)).mode & 0o777).toString(8);
}

async function selectedRelease(): Promise<string> {
  return (await resolveCurrentRelease(server.path(CURRENT_LINK), server.path(RELEASES_DIR))).directory;
}

describe("a new installation", () => {
  it("appears complete, with the layout and modes the release controller expects", async () => {
    await stage();

    expect(await selectedRelease()).toBe(server.path(releaseDirectory("0.91.0")));
    expect(read(RELEASE_ENV_PATH)).toBe(read(`${releaseDirectory("0.91.0")}/release.env`));
    expect(await readInstallationState(server.host)).toEqual(staged);
    expect(Object.fromEntries([
      "/opt/osinara", ENV_PATH, MODEL_CONFIG_PATH, RELEASES_DIR, releaseDirectory("0.91.0"), RELEASE_ENV_PATH,
      `${releaseDirectory("0.91.0")}/compose.production.yaml`, `${releaseDirectory("0.91.0")}/osinara-deployment.json`,
      TLS_ENV_PATH, TLS_COMPOSE_PATH, TLS_ROUTE_PATH, INSTALL_STATE_DIR, INSTALL_STATE_PATH,
    ].map((path) => [path.replace("/opt/osinara", "."), mode(path)]))).toEqual({
      ".": "750",
      "./.env": "600",
      "./.install": "700",
      "./.install/state.json": "600",
      "./agent-model-providers.json": "644",
      "./release.env": "600",
      "./releases": "750",
      "./releases/v0.91.0": "750",
      "./releases/v0.91.0/compose.production.yaml": "644",
      "./releases/v0.91.0/osinara-deployment.json": "644",
      "./tls/.env": "600",
      "./tls/compose.yaml": "644",
      "./tls/dynamic/osinara.yaml": "644",
    });
    expect(existsSync(server.host.paths.stagingDir)).toBe(false);
  });

  it("is absent after a kill at any change, and the next run puts it whole", async () => {
    const { baseDir } = server.host.paths;

    await server.killEverywhere({
      arrange: async () => {
        await server.host.fs.rm(baseDir, { force: true, recursive: true });
      },
      check: async () => {
        expect(existsSync(baseDir)).toBe(false);
        await stage();
        expect(await readInstallationState(server.host)).toEqual(staged);
        expect(read(ENV_PATH)).toBe(SECRETS);
      },
      operation: stage,
    });
  });

  it("never writes over an existing directory", async () => {
    server.put("/opt/osinara/notes.txt", "mine");

    await expect(stage()).rejects.toMatchObject({ code: "OSINARA_INSTALL_EXISTING_STATE" });

    expect(readdirSync(server.host.paths.baseDir)).toEqual(["notes.txt"]);
  });

  it("refuses a parent directory that is a link: updates would never run from there", async () => {
    const { host } = server;
    symlinkSync(join(host.paths.baseDir, ".."), join(host.paths.systemdDir, "opt"));
    const linked = join(host.paths.systemdDir, "opt/osinara");

    await expect(stageInstallation({
      environment: Buffer.from(SECRETS), host: { ...host, paths: { ...host.paths, baseDir: linked } },
      modelConfig: Buffer.from("{}\n"), release: release(), state: staged, tlsFiles,
    })).rejects.toMatchObject({ code: "OSINARA_INSTALL_HOST_PATH_INVALID" });
  });

  it.each(["../.env", "dynamic/../../.env", "deep/er/file", "/etc/passwd"])(
    "does not put a TLS file at %s", async (path) => {
      await expect(stageInstallation({
        environment: Buffer.from(SECRETS), host: server.host, modelConfig: Buffer.from("{}\n"),
        release: release(), state: staged, tlsFiles: [{ bytes: Buffer.from("x"), mode: 0o600, path }],
      })).rejects.toMatchObject({ cause: expect.objectContaining({ message: expect.stringContaining(path) }) });
      expect(existsSync(server.host.paths.baseDir)).toBe(false);
    },
  );
});

describe("continuing with a newer program", () => {
  const restage = () => restageRelease({ host: server.host, release: release("0.92.0"), tlsFiles });

  it("adds and selects the newer release and keeps every secret", async () => {
    await stage();

    const state = await restage();

    expect(state).toEqual({ ...staged, cliVersion: "0.92.0", releaseVersion: "0.92.0" });
    expect(await selectedRelease()).toBe(server.path(releaseDirectory("0.92.0")));
    expect(read(RELEASE_ENV_PATH)).toBe("OSINARA_APP_IMAGE=0.92.0\n");
    expect(read(ENV_PATH)).toBe(SECRETS);
  });

  it("always has a working release selected when killed, and finishes on the next run", async () => {
    await server.killEverywhere({
      arrange: async () => {
        await server.host.fs.rm(server.host.paths.baseDir, { force: true, recursive: true });
        await stage();
      },
      check: async () => {
        const selected = await selectedRelease();
        const version = selected.endsWith("v0.92.0") ? "0.92.0" : "0.91.0";
        expect(readFileSync(join(selected, "compose.production.yaml"), "utf8")).toBe(`# compose ${version}\n`);
        expect(readFileSync(join(selected, "release.env"), "utf8")).toBe(`OSINARA_APP_IMAGE=${version}\n`);
        expect(read(ENV_PATH)).toBe(SECRETS);

        await restage();
        expect((await readInstallationState(server.host))?.releaseVersion).toBe("0.92.0");
        expect(read(RELEASE_ENV_PATH)).toBe("OSINARA_APP_IMAGE=0.92.0\n");
      },
      operation: restage,
    });
  });

  it("refuses to go back to an older release", async () => {
    await stage();

    await expect(restageRelease({ host: server.host, release: release("0.90.9"), tlsFiles }))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_DOWNGRADE_REFUSED" });

    expect(existsSync(server.path(releaseDirectory("0.90.9")))).toBe(false);
  });
});
