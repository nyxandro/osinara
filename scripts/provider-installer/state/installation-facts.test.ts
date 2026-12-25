/**
 * Server inspection tests: real files, answers of Docker as its command prints them.
 *
 * Constructs covered:
 * - Files, units, Docker resources and the owner of an installation, read without a single change.
 * - A server without Docker has no Docker resources; a Docker that is silent gives no facts at all.
 * - Names of the released Compose files and of this module are the same.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { InstallerError } from "../errors.js";
import {
  ENV_PATH,
  INSTALL_STATE_PATH,
  REMOVAL_MARKER_PATH,
  TLS_ROUTE_PATH,
} from "../host-layout.js";
import {
  APPLICATION_NETWORKS,
  APPLICATION_PROJECT,
  APPLICATION_VOLUMES,
  CERTIFICATE_VOLUME,
  NO_DOCKER_RESOURCES,
  TLS_PROJECT,
} from "./docker-resources.js";
import { createFakeServer, type FakeServer } from "./fake-server.test-support.js";
import { installationState } from "./installation.test-support.js";
import { collectInstallationFacts, type InstallationFacts } from "./installation-facts.js";

const projectRoot = new URL("../../../", import.meta.url).pathname;
let server: FakeServer;

beforeEach(() => {
  server = createFakeServer();
});

afterEach(() => server.dispose());

async function collect(): Promise<InstallationFacts> {
  server.revive();
  const facts = await collectInstallationFacts(server);
  expect(server.changeCount).toBe(0);
  return facts;
}

describe("what is on the server", () => {
  it("finds nothing on a clean server", async () => {
    await expect(collect()).resolves.toMatchObject({
      docker: NO_DOCKER_RESOURCES, leftoverDirectories: [], owner: { kind: "unknown" }, tree: null, units: [],
    });
  });

  it("describes a running installation", async () => {
    server.put(ENV_PATH, "X=1\n");
    server.put(INSTALL_STATE_PATH, JSON.stringify(installationState()));
    server.put(TLS_ROUTE_PATH, "http: {}\n");
    server.putUnit("osinara-deploy.service", readFileSync(join(projectRoot, "infra/systemd/osinara-deploy.service"), "utf8"));
    server.putUnit("osinara-deploy.timer", readFileSync(join(projectRoot, "infra/systemd/osinara-deploy.timer"), "utf8"));
    server.startEverything("2026-12-24T22:00:07+03:00");
    server.addSandboxContainer();
    server.volumes.push({ createdAt: "2026-01-01T00:00:00Z", labels: null, name: "osinara-production-postgres-data-old" });

    const facts = await collect();

    expect(facts.tree).toEqual({
      foreignPaths: [], hasBackups: false, hasEnvironment: true, isEmpty: false, removal: null,
      state: installationState(),
    });
    expect(facts.units.map(({ runsOsinara }) => runsOsinara)).toEqual([true, true]);
    expect(facts.docker.applicationContainers.map(({ service, state }) => `${service} ${state}`))
      .toEqual(["postgres running", "agent running", "edge running", "migrate exited"]);
    expect(facts.docker.tlsContainers.map(({ service }) => service)).toEqual(["traefik"]);
    expect(facts.docker.sandboxContainers).toEqual(["osinara-sandbox-1"]);
    expect(facts.docker.volumes.map(({ name }) => name)).toEqual([...APPLICATION_VOLUMES, CERTIFICATE_VOLUME]);
    expect(facts.docker.volumes[0]).toEqual({
      createdAt: new Date("2026-12-24T19:00:07Z"), name: "osinara-production-postgres-data", project: APPLICATION_PROJECT,
    });
    expect(facts.docker.networks).toEqual(APPLICATION_NETWORKS.map((name) => ({ name, project: APPLICATION_PROJECT })));
  });

  it("reports the person's own files and stays quiet about unfinished files of Osinara", async () => {
    for (const own of [
      ".env.installing", ".env.tmp-4242", ".current.tmp.77", ".release.env.tmp.77", ".deploy.Ab12Cd/x", "backups/.keep",
      ".model-config.lock", "tls/dynamic/osinara.yaml.installing", "tls/dynamic/osinara-ip-key.pem",
      "tls/.env", "tls/compose.yaml", "bin/production-deploy.sh", "bin/controller/v0.91.0/main.sh", "releases/v0.91.0/release.env",
    ]) server.put(`/opt/osinara/${own}`, "");
    const notes = server.put("/opt/osinara/notes.txt", "");
    const shop = server.put("/opt/osinara/tls/dynamic/shop.yaml", "");

    const certificate = server.put("/opt/osinara/tls/certs/shop.key", "");
    const archive = server.put("/opt/osinara/releases/notes.txt", "");

    const { tree } = await collect();

    expect(tree?.foreignPaths).toEqual([notes, shop, dirname(certificate), archive]);
  });

  it("notices an unfinished removal and directories left next to the place", async () => {
    server.put(INSTALL_STATE_PATH, JSON.stringify(installationState()));
    server.put(REMOVAL_MARKER_PATH, "{\"keepCertificates\":true}\n");
    await server.host.fs.mkdir(server.host.paths.discardedDir);

    await expect(collect()).resolves.toMatchObject({
      leftoverDirectories: [server.host.paths.discardedDir], tree: { removal: { keepCertificates: true } },
    });
  });

  it("does not mistake somebody's unit for the update program", async () => {
    const path = server.putUnit("osinara-deploy.service", "[Service]\nExecStart=/usr/local/bin/my-script\n");

    await expect(collect()).resolves.toMatchObject({ units: [{ path, runsOsinara: false }] });
  });
});

describe("the owner", () => {
  it.each([
    ["owned", "exists"],
    ["empty", "absent"],
    ["without-tables", "absent"],
    ["broken", "unknown"],
  ] as const)("database %s: %s", async (database, kind) => {
    server.startEverything("2026-12-24T19:00:07Z");
    server.database = database;

    await expect(collect()).resolves.toMatchObject({ owner: { kind } });
  });
});

describe("Docker itself", () => {
  it("has no resources when it is not installed, even when its client is", async () => {
    server.dockerInstalled = false;
    server.dockerAnswers = false;

    await expect(collect()).resolves.toMatchObject({ docker: NO_DOCKER_RESOURCES, owner: { kind: "unknown" } });
  });

  it("is asked even when its service is in an unusual place", async () => {
    server.dockerInstalled = false;
    server.startEverything("2026-12-24T19:00:07Z");

    const { docker } = await collect();

    expect(docker.applicationContainers).not.toEqual([]);
  });

  it("gives no facts when it is installed and silent", async () => {
    server.dockerAnswers = false;

    await expect(collect()).rejects.toMatchObject({
      cause: expect.objectContaining({ message: expect.stringContaining("Cannot connect to the Docker daemon") }),
      code: "OSINARA_INSTALL_DOCKER_UNREACHABLE",
      hint: expect.stringContaining("systemctl start docker"),
    });
  });
});

it("passes a cancelled installation through instead of blaming Docker or the database", async () => {
  const cancelled = new InstallerError("OSINARA_INSTALL_CANCELLED", "Установка прервана");
  server.startEverything("2026-12-24T19:00:07Z");

  for (const interrupted of ["ps", "exec"]) {
    await expect(collectInstallationFacts({
      host: server.host,
      run: async (input) => {
        if (input.args[0] === interrupted) throw cancelled;
        return await server.run(input);
      },
    })).rejects.toBe(cancelled);
  }
});

it("knows every volume and network the released Compose files name", () => {
  const names = (path: string): string[] =>
    [...readFileSync(join(projectRoot, path), "utf8").matchAll(/^ {4}name: (\S+)$/gmu)].map((match) => match[1]!);
  const projectOf = (path: string): string => /^name: (\S+)$/mu.exec(readFileSync(join(projectRoot, path), "utf8"))![1]!;

  expect(names("compose.production.yaml").sort()).toEqual([...APPLICATION_VOLUMES, ...APPLICATION_NETWORKS].sort());
  expect(names("infra/traefik/compose.yaml")).toContain(CERTIFICATE_VOLUME);
  expect(projectOf("compose.production.yaml")).toBe(APPLICATION_PROJECT);
  expect(projectOf("infra/traefik/compose.yaml")).toBe(TLS_PROJECT);
});
