/**
 * Compose commands of the installation.
 *
 * Constructs covered:
 * - Files: the release `current` selects, with the server's `.env` and its own image references.
 * - Starting everything: stuck services are stopped first, right ones are left alone; a failed start names
 *   the services and keeps their logs.
 * - `findOwner`: starts only the database, and only when it is down.
 * - What runs before the images are downloaded touches nothing else.
 * - A stopped program is never explained as a Docker failure.
 */
import { describe, expect, it } from "vitest";

import { commandFailure, commandTimeout } from "../docker-setup/setup-host.test-support.js";
import { describeError } from "../errors.js";
import { ENV_PATH, RELEASES_DIR, TLS_COMPOSE_PATH, TLS_ENV_PATH } from "../host-layout.js";
import { cancelled } from "./context.js";
import { createDockerStack, type DockerStack } from "./docker-stack.js";
import { createInstallTest, failureOf, OWNER_CODE, putInstallation, type InstallTest } from "./fake-docker.test-support.js";
import { RELEASE_VERSION } from "./install-context.test-support.js";

async function prepare(): Promise<{ stack: DockerStack; test: InstallTest }> {
  const test = createInstallTest();
  await putInstallation(test);
  return { stack: createDockerStack(test.context), test };
}

const serviceStates = ({ server }: InstallTest): Record<string, string> =>
  Object.fromEntries(server.containers.map(({ name, state }) => [name.split("-").slice(2, -1).join("-"), state]));

describe("starting Osinara", () => {
  it("uses the selected release, the server's settings and no builds", async () => {
    const { stack, test } = await prepare();

    await stack.startApplication();

    const release = test.server.path(`${RELEASES_DIR}/v${RELEASE_VERSION}`);
    const start = test.docker.composeCalls.at(-1)!;
    expect(start.file).toBe(`${release}/compose.production.yaml`);
    expect(start.envFiles).toEqual([test.server.path(ENV_PATH), `${release}/release.env`]);
    expect(start.args).toEqual(expect.arrayContaining(["up", "--detach", "--no-build", "--wait"]));
    // Compose waits up to ten minutes for each dependency in turn; the command must outlive that.
    expect(start.timeoutMs).toBeGreaterThan(10 * 60_000);
  });

  it("stops services Docker shows as restarting or unhealthy first, and only them", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    test.docker.setState("agent", "restarting");
    test.docker.setState("edge", "running", "unhealthy");

    await stack.startApplication();

    expect(test.docker.changes[0]).toBe("application stop agent edge");
    expect(test.docker.changes[1]).toMatch(/^application up /u);
    expect(serviceStates(test)).toMatchObject({ agent: "running", edge: "running", postgres: "running" });
  });

  it("starts edge afresh even before Docker calls it unhealthy, and never stops the database", async () => {
    // Alone, edge turns unhealthy about 100 seconds after its start, in the middle of the others starting.
    // Stopping a database that is creating itself for the first time leaves one that never starts.
    const { stack, test } = await prepare();
    test.docker.startEverything();
    test.docker.setState("edge", "running", "starting");
    test.docker.setState("postgres", "running", "unhealthy");

    // Compose itself refuses to go on with an unhealthy database; what matters is what was stopped.
    await stack.startApplication().catch(() => undefined);

    expect(test.docker.changes.filter((line) => line.startsWith("application stop"))).toEqual(["application stop edge"]);
  });

  it("stops nothing when everything is right or not there yet", async () => {
    const { stack, test } = await prepare();

    await stack.startApplication();
    await stack.startApplication();

    expect(test.docker.changes.filter((line) => line.startsWith("application stop"))).toEqual([]);
  });

  it("names the services that did not start and keeps their last words", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    test.docker.logs = "Error: relation does not exist\n";
    test.docker.before = (line) => {
      if (!line.startsWith("application up")) return;
      test.docker.setState("migrate", "restarting");
      test.docker.setState("agent", "exited");
      throw commandFailure("docker", "service \"migrate\" didn't complete successfully: exit 1", 1);
    };

    const { code, explanations } = describeError(await failureOf(stack.startApplication()));

    expect(code).toBe("OSINARA_INSTALL_SERVICES_FAILED");
    expect(explanations.join()).toMatch(/migrate.*agent/u);
    expect(explanations.join()).not.toContain("postgres");
    expect(test.events.filter(({ event }) => event === "SERVICE_LOG").map(({ details }) => details)).toEqual([
      { service: "migrate", tail: "Error: relation does not exist\n" },
      { service: "agent", tail: "Error: relation does not exist\n" },
    ]);
  });

  it("explains a known reason without asking Compose about services", async () => {
    const { stack, test } = await prepare();
    test.docker.before = (line) => {
      if (line.startsWith("application up")) throw commandFailure("docker", "no space left on device", 1);
    };

    expect(describeError(await failureOf(stack.startApplication())).code).toBe("OSINARA_INSTALL_DISK_FULL");
    expect(test.docker.journal.at(-1)).toMatch(/^application up/u);
  });
});

describe("the owner", () => {
  it("is asked of a running database without starting anything", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    test.server.database = "owned";

    await expect(stack.findOwner()).resolves.toEqual({ kind: "exists" });

    expect(test.docker.changes).toEqual([]);
  });

  it("is found by starting the database alone when it is down", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    for (const service of ["agent", "edge", "postgres"]) test.docker.setState(service, "exited");
    test.server.database = "owned";

    await expect(stack.findOwner()).resolves.toEqual({ kind: "exists" });

    expect(serviceStates(test)).toMatchObject({ agent: "exited", edge: "exited", postgres: "running" });
  });

  it("stays unknown when the database does not start", async () => {
    const { stack, test } = await prepare();
    test.docker.before = (line) => {
      if (line.startsWith("application up")) throw commandFailure("docker", "dependency failed to start", 1);
    };

    await expect(stack.findOwner()).resolves.toMatchObject({ kind: "unknown" });
  });

  it("stays unknown when the database runs and does not answer", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    test.server.database = "broken";

    await expect(stack.findOwner()).resolves.toMatchObject({ kind: "unknown" });
  });

  it("gets a code from a separate container, without touching the running ones", async () => {
    const { stack, test } = await prepare();
    test.docker.startEverything();
    const before = structuredClone(test.server.containers);

    await expect(stack.createOwnerCode()).resolves.toMatchObject({ bootstrapCode: OWNER_CODE });

    expect(test.server.containers).toEqual(before);
    expect(test.docker.composeCalls.at(-1)!.args).toEqual(expect.arrayContaining(["--no-deps", "--rm"]));
  });
});

describe("the parts that start before the rest", () => {
  it.each([
    ["edge", (stack: DockerStack) => stack.startEdge()],
    ["memory-embedding", (stack: DockerStack) => stack.memoryModel.start()],
  ])("%s starts alone, so the database is not created", async (service, start) => {
    const { stack, test } = await prepare();

    await start(stack);

    expect(serviceStates(test)).toEqual({ [service]: "running" });
    expect(test.server.volumes).toEqual([]);
  });

  it("names the images of the release, and the one of edge without its dependencies", async () => {
    const { stack } = await prepare();

    const images = await stack.applicationImages();

    expect(images.length).toBeGreaterThan(1);
    expect(new Set(images).size).toBe(images.length);
    await expect(stack.edgeImage()).resolves.toMatch(/^ghcr\.io\/nyxandro\/osinara-edge@sha256:/u);
    expect(images).toContain(await stack.edgeImage());
  });

  it("tells whether the HTTPS service was already running", async () => {
    const { stack, test } = await prepare();

    await expect(stack.startProxy()).resolves.toEqual({ wasRunning: false });
    await expect(stack.startProxy()).resolves.toEqual({ wasRunning: true });

    const call = test.docker.composeCalls.at(-1)!;
    expect(call.file).toBe(test.server.path(TLS_COMPOSE_PATH));
    expect(call.envFiles).toEqual([test.server.path(TLS_ENV_PATH)]);
  });

  it("reads the state and the size of the memory model", async () => {
    const { stack } = await prepare();
    await stack.memoryModel.start();

    await expect(stack.memoryModel.containerHealth()).resolves.toEqual({
      exitCode: 0, health: "healthy", oomKilled: false, restartCount: 0,
    });
    await expect(stack.memoryModel.downloadedBytes()).resolves.toBe(487_351_240);
  });
});

describe("a refusal of Docker", () => {
  const CALLS: readonly (readonly [string, (stack: DockerStack) => Promise<unknown>])[] = [
    ["applicationImages", (stack) => stack.applicationImages()],
    ["createOwnerCode", (stack) => stack.createOwnerCode()],
    ["memoryModel.start", (stack) => stack.memoryModel.start()],
    ["proxyImages", (stack) => stack.proxyImages()],
    ["restartProxy", (stack) => stack.restartProxy()],
    ["startApplication", (stack) => stack.startApplication()],
    ["startEdge", (stack) => stack.startEdge()],
    ["startProxy", (stack) => stack.startProxy()],
  ];

  it.each(CALLS)("in %s is explained instead of showing the command", async (_name, call) => {
    const { stack, test } = await prepare();
    let first = true;
    test.docker.before = () => {
      if (!first) return;
      first = false;
      throw commandTimeout("docker");
    };

    expect(describeError(await failureOf(call(stack))).code).toMatch(/^OSINARA_INSTALL_(?:DOCKER_STEP|SERVICES)_FAILED$/u);
  });

  it.each(CALLS)("in %s after a stop stays a stop", async (_name, call) => {
    const { stack, test } = await prepare();
    const stopped = cancelled();
    test.docker.before = () => { throw stopped; };

    await expect(failureOf(call(stack))).resolves.toBe(stopped);
  });
});
