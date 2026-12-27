/**
 * The server before the first question.
 *
 * Constructs covered:
 * - `prepareServer`: everything that blocks is shown at once and nothing is asked; risks are asked about
 *   once; Docker, programs and the service only with consent; what an earlier attempt has already taken.
 * - `readPorts`: Osinara's own containers do not hold the ports against it, strangers do.
 */
import { describe, expect, it } from "vitest";

import { CANCELLED_CODE, isInstallerError } from "../errors.js";
import { createTestHost, commandFailure } from "../docker-setup/setup-host.test-support.js";
import type { HostFacts } from "../preflight/host-facts.js";
import { INSTALLER_PORTS, type PortListener } from "../preflight/host-ports.js";
import { TLS_PROJECT } from "../state/docker-resources.js";
import { createInstallTest, type InstallTest } from "./fake-docker.test-support.js";
import { GOOD_SERVER, type Answer } from "./install-context.test-support.js";
import { prepareServer, readPorts } from "./server-check.js";

const GIGABYTE = 1024 ** 3;
const SIGNED_INDEX = "-----END PGP SIGNATURE-----";
const DOCKER_PROGRAMS = ["/usr/bin/docker", "/usr/bin/dockerd"];

const listener = (port: number, processName: string): PortListener => ({ address: "0.0.0.0", pid: 7, port, processName });
const disk = (freeGigabytes: number) => ({
  device: 1, freeBytes: freeGigabytes * GIGABYTE, path: "/var/lib/docker", totalBytes: 50 * GIGABYTE,
});

interface Scenario {
  readonly answers?: readonly Answer[];
  /** False: there is no Docker until its packages are installed. */
  readonly docker?: boolean;
  readonly facts?: Partial<HostFacts>;
  readonly fetch?: typeof globalThis.fetch;
  /** What `docker image ls` finds. */
  readonly ownImages?: string;
}

function arrange({ answers = [], docker = true, facts = {}, fetch, ownImages = "" }: Scenario = {}): {
  readonly commands: string[];
  readonly factsAskedFor: (string | undefined)[];
  readonly test: InstallTest;
} {
  const commands: string[] = [];
  const factsAskedFor: (string | undefined)[] = [];
  const executables = docker ? [...DOCKER_PROGRAMS] : [];
  const test: InstallTest = createInstallTest({
    answers,
    collectFacts: async (dataRoot) => {
      factsAskedFor.push(dataRoot);
      return { ...GOOD_SERVER, ...facts };
    },
    fetch: fetch ?? (async () => new Response(SIGNED_INDEX)),
    setupHost: createTestHost({ executables }),
  });
  const run: InstallTest["context"]["run"] = async (input) => {
    const line = [input.command, ...input.args].join(" ");
    if (line.startsWith("docker image ls")) return Buffer.from(ownImages);
    if (input.command !== "apt-get" && input.command !== "dpkg") return await test.docker.run(input);
    commands.push(line);
    if (line.includes("docker-ce") && !line.includes("--download-only")) executables.push(...DOCKER_PROGRAMS);
    return Buffer.alloc(0);
  };
  const setupHost = { ...test.context.setupHost, isExecutable: async (path: string) => executables.includes(path) };
  return { commands, factsAskedFor, test: { ...test, context: { ...test.context, run, setupHost } } };
}

async function codeOf(work: Promise<unknown>): Promise<string> {
  const error = await work.then(() => { throw new Error("the server was accepted"); }, (reason: unknown) => reason);
  if (!isInstallerError(error)) throw error;
  return error.code;
}

const kinds = ({ asked }: InstallTest): string[] => asked.map(({ kind }) => kind);
const changesOf = ({ docker }: InstallTest): string[] => docker.changes;

describe("a server that is not suitable", () => {
  it("hears every reason in one visit and is asked nothing", async () => {
    const { commands, test } = arrange({
      docker: false,
      facts: {
        architecture: "arm64",
        imageDisk: disk(3),
        memoryBytes: GIGABYTE,
        missingCommands: ["jq"],
        portListeners: [listener(INSTALLER_PORTS.edge, "nginx")],
      },
      fetch: async (url) => {
        if (String(url).includes("api.telegram.org")) throw new Error("ETIMEDOUT");
        return new Response(null, { status: 200 });
      },
    });

    await expect(codeOf(prepareServer(test.context, "first"))).resolves.toBe("OSINARA_HOST_NOT_READY");

    expect([...test.failures].sort()).toEqual([
      "OSINARA_HOST_ARCHITECTURE_UNSUPPORTED", "OSINARA_HOST_DISK_INSUFFICIENT", "OSINARA_HOST_MEMORY_INSUFFICIENT",
      "OSINARA_HOST_PORT_TAKEN", "OSINARA_NETWORK_TELEGRAM_UNREACHABLE",
    ]);
    expect(test.asked).toEqual([]);
    expect(commands).toEqual([]);
    expect(changesOf(test)).toEqual([]);
  });

  it("learns about an unsuitable Docker together with the rest", async () => {
    const { test } = arrange({ facts: { memoryBytes: GIGABYTE } });
    const { run } = test.context;
    const context: InstallTest["context"] = { ...test.context, run: async (input) =>
      input.args.join(" ").startsWith("version") ? Buffer.from("20.10.5\n") : await run(input) };

    await expect(codeOf(prepareServer(context, "first"))).resolves.toBe("OSINARA_HOST_NOT_READY");

    expect(test.failures).toHaveLength(2);
    expect(test.failures).toContain("OSINARA_HOST_MEMORY_INSUFFICIENT");
    expect(test.asked).toEqual([]);
  });

  it("is still refused when an interrupted installation continues on it", async () => {
    const { test } = arrange({ facts: { memoryBytes: GIGABYTE } });

    await expect(codeOf(prepareServer(test.context, "continued"))).resolves.toBe("OSINARA_HOST_NOT_READY");
  });
});

describe("a risky server", () => {
  const facts = { containerType: "lxc", imageDisk: disk(15) } as const;

  it("is asked about all risks with one question", async () => {
    const { test } = arrange({ answers: ["yes"], facts });

    await prepareServer(test.context, "first");

    expect(kinds(test)).toEqual(["confirm"]);
    expect(test.asked[0]?.defaultValue).toBe("no");
    expect(test.shown.filter(({ kind }) => kind === "warning")).toHaveLength(2);
  });

  it("is left alone when the person does not want to go on", async () => {
    const { commands, test } = arrange({ answers: ["no"], docker: false, facts });

    await expect(codeOf(prepareServer(test.context, "first"))).resolves.toBe(CANCELLED_CODE);

    expect(commands).toEqual([]);
    expect(changesOf(test)).toEqual([]);
  });

  it("is not asked about the same risks when the installation continues", async () => {
    const { test } = arrange({ facts });

    await prepareServer(test.context, "continued");

    expect(test.asked).toEqual([]);
  });
});

describe("Docker", () => {
  it("that is ready needs no question, and its own disk is measured", async () => {
    const { commands, factsAskedFor, test } = arrange();

    await prepareServer(test.context, "first");

    expect(test.asked).toEqual([]);
    expect(factsAskedFor).toEqual(["/var/lib/docker"]);
    expect(commands).toEqual([]);
    expect(changesOf(test)).toEqual([]);
  });

  it("is installed together with missing programs after one consent", async () => {
    const { commands, test } = arrange({ answers: ["yes"], docker: false, facts: { missingCommands: ["jq"] } });

    await prepareServer(test.context, "first");

    expect(kinds(test)).toEqual(["confirm"]);
    expect(commands.some((line) => /^apt-get .*install.* jq(?: |$)/u.test(line))).toBe(true);
    expect(commands.some((line) => /^apt-get .*install.* docker-ce(?: |$)/u.test(line))).toBe(true);
    expect(changesOf(test)).toEqual(["systemctl enable --now docker"]);
  });

  it("is not installed without consent", async () => {
    const { commands, test } = arrange({ answers: ["no"], docker: false });

    await expect(codeOf(prepareServer(test.context, "first"))).resolves.toBe(CANCELLED_CODE);

    expect(commands).toEqual([]);
    expect(changesOf(test)).toEqual([]);
  });

  it("cannot be installed on a system without apt, and that is not a question", async () => {
    const os = { id: "fedora", idLike: [], prettyName: "Fedora 43", versionId: "43" };
    const { commands, test } = arrange({ docker: false, facts: { os } });

    await expect(codeOf(prepareServer(test.context, "first"))).resolves.toBe("OSINARA_DOCKER_MISSING");

    expect(test.asked).toEqual([]);
    expect(commands).toEqual([]);
  });

  it.each([["yes", ["systemctl enable --now docker"]], ["no", []]] as const)(
    "that stands still is started only with consent: %s", async (answer, changes) => {
      const { test } = arrange({ answers: [answer] });
      test.server.dockerAnswers = false;

      const code = await prepareServer(test.context, "first").then(() => "ready", (error: unknown) => {
        if (!isInstallerError(error)) throw error;
        return error.code;
      });

      expect(code).toBe(answer === "yes" ? "ready" : CANCELLED_CODE);
      expect(changesOf(test)).toEqual(changes);
    },
  );

  it("is not touched when only programs are missing, and those need consent too", async () => {
    const refused = arrange({ answers: ["no"], facts: { missingCommands: ["jq", "flock"] } });
    await expect(codeOf(prepareServer(refused.test.context, "first"))).resolves.toBe(CANCELLED_CODE);
    expect(refused.commands).toEqual([]);

    const agreed = arrange({ answers: ["yes"], facts: { missingCommands: ["jq", "flock"] } });
    await prepareServer(agreed.test.context, "first");
    expect(agreed.commands.at(-1)).toMatch(/^apt-get .*install.* jq util-linux$/u);
    expect(agreed.commands.join("\n")).not.toContain("docker-ce");
    expect(changesOf(agreed.test)).toEqual([]);
  });

  it("that does not come up after its installation stops the program", async () => {
    const { test } = arrange({ answers: ["yes"], docker: false });
    const { run } = test.context;
    const context: InstallTest["context"] = { ...test.context, run: async (input) => {
      if (input.command === "systemctl") throw commandFailure("systemctl", "Job for docker.service failed", 1);
      return input.command === "journalctl" ? Buffer.from("no space left") : await run(input);
    } };

    await expect(codeOf(prepareServer(context, "first"))).resolves.toBe("OSINARA_DOCKER_NOT_STARTED");
  });
});

describe("what an earlier attempt has already taken", () => {
  const ownPorts = Object.values(INSTALLER_PORTS).map((port) => listener(port, "docker-proxy"));

  it("does not count as a busy port while the containers are ours", async () => {
    const { test } = arrange({ facts: { portListeners: ownPorts } });
    test.docker.startEverything();

    await prepareServer(test.context, "first");

    expect(test.failures).toEqual([]);
    await expect(readPorts(test.context)).resolves.toMatchObject({
      edge: { explanation: null }, http: { explanation: null }, https: { explanation: null },
    });
  });

  it("does not excuse a stranger on the ports of stopped containers", async () => {
    const { test } = arrange({ facts: { portListeners: ownPorts } });
    test.docker.startEverything();
    test.docker.setState("edge", "exited");
    test.docker.setState("traefik", "exited");

    await expect(codeOf(prepareServer(test.context, "continued"))).resolves.toBe("OSINARA_HOST_NOT_READY");

    expect(test.failures).toEqual(["OSINARA_HOST_PORT_TAKEN"]);
    const ports = await readPorts(test.context);
    expect([ports.edge, ports.http, ports.https].map(({ explanation }) => explanation)).not.toContain(null);
  });

  it("tells our Traefik from our edge", async () => {
    const { test } = arrange({ facts: { portListeners: ownPorts } });
    test.server.addContainer("edge");

    await expect(readPorts(test.context)).resolves.toMatchObject({
      edge: { explanation: null }, http: { explanation: expect.any(String) }, https: { explanation: expect.any(String) },
    });

    test.server.containers = [];
    test.server.addContainer("traefik", { project: TLS_PROJECT });
    await expect(readPorts(test.context)).resolves.toMatchObject({
      edge: { explanation: expect.any(String) }, http: { explanation: null }, https: { explanation: null },
    });
  });

  it("leaves web servers on 80 and 443 for the question about the address", async () => {
    const { test } = arrange({ facts: { portListeners: [listener(80, "nginx"), listener(443, "nginx")] } });

    await prepareServer(test.context, "first");

    expect(test.failures).toEqual([]);
    expect(test.asked).toEqual([]);
  });

  it("does not measure the disk again when our images already lie on it", async () => {
    const { test } = arrange({ facts: { imageDisk: disk(3) }, ownImages: "sha256:1\n" });

    await prepareServer(test.context, "first");

    expect(test.failures).toEqual([]);
    expect(test.asked).toEqual([]);
  });

  it("does not measure the disk of a continued installation", async () => {
    const { test } = arrange({ facts: { imageDisk: disk(3) } });

    await prepareServer(test.context, "continued");

    expect(test.failures).toEqual([]);
  });
});
