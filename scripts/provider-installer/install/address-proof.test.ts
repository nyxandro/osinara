/**
 * The proof of the public address.
 *
 * Constructs covered:
 * - The exhausted quota of sslip.io, and only it, moves the installation to the bare IP by itself.
 * - Every other refusal is a question; a stopped program is not.
 * - Traefik is restarted only when it ran before without a trusted certificate.
 * - The files follow the address of the state, also after a stop between the two.
 * - Somebody else's proxy: our Traefik never starts, and requests have to reach `edge`.
 */
import { readFileSync, writeFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { PublicHealth, PublicHealthRequest } from "../address/https-proof.js";
import { TEST_ADDRESS, TEST_CERTIFICATE, TEST_KEY } from "../address/certificate.test-support.js";
import { ENV_PATH, TLS_COMPOSE_PATH, TLS_ENV_PATH, TLS_ROUTE_PATH } from "../host-layout.js";
import { readInstallationState, updateInstallationState, type InstallationState } from "../state/installation-state.js";
import { proveAddress } from "./address-proof.js";
import { CANCELLED_CODE } from "../errors.js";
import { createDockerStack } from "./docker-stack.js";
import { createInstallTest, putInstallation, type InstallTest } from "./fake-docker.test-support.js";
import type { Answer } from "./install-context.test-support.js";

const SSLIP = "8-8-4-4.sslip.io";
const DOMAIN = "bot.example.com";
const TRUSTED: PublicHealth = { status: 502, tls: "trusted" };
const UNTRUSTED: PublicHealth = { error: "DEPTH_ZERO_SELF_SIGNED_CERT", status: 404, tls: "untrusted" };
const SHARED_QUOTA = "too many certificates (50) already issued for \"sslip.io\" in the last 168h0m0s, retry after 2026-12-25 10:00:00 UTC";
const SAME_NAME = "too many certificates (5) already issued for this exact set of identifiers in the last 168h0m0s, retry after 2026-12-25 10:00:00 UTC";

/** One refusal of Let's Encrypt in Traefik's log. */
function refusal(hostname: string, type: string, detail: string, time = "2026-12-24T19:00:01Z"): string {
  return `${JSON.stringify({
    domains: [hostname],
    error: `[${hostname}] acme: error: 400 :: urn:ietf:params:acme:error:${type} :: ${detail}`,
    message: "Unable to obtain ACME certificate for domains",
    time,
  })}\n`;
}

interface Scenario {
  readonly answers?: readonly Answer[];
  readonly health: (request: PublicHealthRequest, test: InstallTest) => PublicHealth;
  readonly state?: Partial<InstallationState>;
}

async function arrange({ answers = [], health, state = {} }: Scenario): Promise<{
  readonly prove: () => Promise<InstallationState>;
  readonly requests: PublicHealthRequest[];
  readonly test: InstallTest;
}> {
  const requests: PublicHealthRequest[] = [];
  const test: InstallTest = createInstallTest({ answers, requestHealth: async (request) => {
    requests.push(request);
    return health(request, test);
  } });
  const run: InstallTest["context"]["run"] = async (input) => {
    if (input.command !== "openssl") return await test.docker.run(input);
    writeFileSync(input.args[input.args.indexOf("-out") + 1]!, TEST_CERTIFICATE);
    writeFileSync(input.args[input.args.indexOf("-keyout") + 1]!, TEST_KEY);
    return Buffer.alloc(0);
  };
  const context = { ...test.context, run };
  await putInstallation(test, state);
  const prove = async (): Promise<InstallationState> => {
    const saved = await readInstallationState(context.host);
    return await proveAddress(context, createDockerStack(context), saved!, TEST_ADDRESS);
  };
  return { prove, requests, test };
}

const sslip = { addressKind: "sslip", hostname: SSLIP } as const;
const external = { hostname: DOMAIN, tlsMode: "external" } as const;
const read = ({ server }: InstallTest, path: string): string => readFileSync(server.path(path), "utf8");
const proxyCommands = ({ docker }: InstallTest): string[] =>
  docker.changes.filter((line) => line.startsWith("proxy ")).map((line) => line.split(" ")[1]!);

function expectFilesOf(test: InstallTest, hostname: string): void {
  expect(read(test, ENV_PATH)).toContain(`\nPUBLIC_BASE_URL='https://${hostname}'\n`);
  expect(read(test, TLS_ENV_PATH)).toContain(`OSINARA_HOSTNAME=${hostname}\n`);
  expect(read(test, TLS_ROUTE_PATH)).toContain(hostname);
}

describe("the quota sslip.io shares among everybody", () => {
  it("moves the installation to the IP address without a question", async () => {
    const { prove, requests, test } = await arrange({
      health: ({ ca, url }) => url.includes(TEST_ADDRESS) && ca === TEST_CERTIFICATE ? TRUSTED : UNTRUSTED,
      state: sslip,
    });
    test.docker.logs = refusal(SSLIP, "rateLimited", SHARED_QUOTA);

    await expect(prove()).resolves.toMatchObject({ addressKind: "ip", hostname: TEST_ADDRESS, tlsMode: "managed" });

    expect(test.asked).toEqual([]);
    expect(test.failures).toEqual([]);
    expect(test.shown.map(({ kind }) => kind)).toContain("warning");
    await expect(readInstallationState(test.context.host)).resolves.toMatchObject({ addressKind: "ip", lastError: null });
    expectFilesOf(test, TEST_ADDRESS);
    expect(requests.at(-1)?.ca).toBe(TEST_CERTIFICATE);
  });

  it.each([
    ["the limit of this very name", SSLIP, sslip, refusal(SSLIP, "rateLimited", SAME_NAME)],
    ["too many failed attempts", SSLIP, sslip, refusal(SSLIP, "rateLimited", "too many failed authorizations (5) for \"x\" in the last 1h0m0s")],
    ["a closed port", SSLIP, sslip, refusal(SSLIP, "connection", "8.8.4.4: Timeout during connect (likely firewall problem)")],
    ["the shared limit of the person's own domain", DOMAIN, {}, refusal(DOMAIN, "rateLimited", SHARED_QUOTA)],
  ])("is not confused with %s: that is a question", async (_what, hostname, state, logs) => {
    const { prove, test } = await arrange({ answers: ["stop"], health: () => UNTRUSTED, state });
    test.docker.logs = logs;

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(test.failures).toHaveLength(1);
    expect(test.asked[0]?.options).toEqual(["retry", "change", "ip", "stop"]);
    await expect(readInstallationState(test.context.host)).resolves.toMatchObject({
      hostname, lastError: { code: test.failures[0], step: "public-https" },
    });
  });
});

describe("a refused address", () => {
  it("can be replaced by the IP address", async () => {
    const { prove, test } = await arrange({
      answers: ["ip"], health: ({ url }) => url.includes(TEST_ADDRESS) ? TRUSTED : UNTRUSTED, state: { hostname: DOMAIN },
    });
    test.docker.logs = refusal(DOMAIN, "caa", "CAA record prevents issuance");

    await expect(prove()).resolves.toMatchObject({ addressKind: "ip", hostname: TEST_ADDRESS });
    expectFilesOf(test, TEST_ADDRESS);
  });

  it("can be replaced by another one, and our own Traefik does not make the ports busy", async () => {
    const { prove, test } = await arrange({
      answers: ["change", ""], health: ({ url }) => url.includes(SSLIP) ? TRUSTED : UNTRUSTED, state: { hostname: DOMAIN },
    });
    test.docker.logs = refusal(DOMAIN, "caa", "CAA record prevents issuance");

    await expect(prove()).resolves.toMatchObject({ addressKind: "sslip", hostname: SSLIP, tlsMode: "managed" });
    expect(test.asked.map(({ kind }) => kind)).toEqual(["select", "text"]);
    expectFilesOf(test, SSLIP);
  });

  it("does not offer the IP address when it is the one that fails", async () => {
    const { prove, test } = await arrange({
      answers: ["stop"], health: () => ({ error: "ECONNREFUSED", tls: "none" }), state: { addressKind: "ip", hostname: TEST_ADDRESS },
    });

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });
    expect(test.asked[0]?.options).toEqual(["retry", "change", "stop"]);
  });

  it("asks nothing and records no failure when the program is stopped", async () => {
    const { prove, test } = await arrange({ health: (_request, running) => {
      running.stop();
      return UNTRUSTED;
    } });

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(test.asked).toEqual([]);
    expect(test.failures).toEqual([]);
    await expect(readInstallationState(test.context.host)).resolves.toMatchObject({ lastError: null });
  });
});

describe("Traefik", () => {
  it("that has just started is not restarted", async () => {
    let calls = 0;
    const { prove, test } = await arrange({ health: () => ++calls < 3 ? UNTRUSTED : TRUSTED });

    await prove();

    expect(proxyCommands(test)).toEqual(["up"]);
    expect(test.docker.at("application up")).toBeLessThan(test.docker.at("proxy up"));
  });

  it("that runs with a trusted certificate is left alone", async () => {
    const { prove, requests, test } = await arrange({ health: () => TRUSTED });
    test.docker.startEverything();

    await prove();

    expect(proxyCommands(test)).toEqual(["up"]);
    expect(requests.every(({ connectTo }) => connectTo === "127.0.0.1")).toBe(true);
  });

  it("that runs without one is restarted once, and what it logged before does not count", async () => {
    const restarted = ({ docker }: InstallTest): boolean => docker.journal.some((line) => line.startsWith("proxy restart"));
    let polls = 0;
    const { prove, test } = await arrange({ health: (_request, running) =>
      restarted(running) && ++polls > 2 ? TRUSTED : UNTRUSTED });
    test.docker.startEverything();
    // The old Traefik is refused once more while Compose looks at it, ten seconds before the restart.
    test.docker.logs = refusal(DOMAIN, "connection", "Timeout during connect", "2026-12-24T19:00:05Z");
    test.docker.before = async (line) => {
      if (line.startsWith("proxy up")) await test.context.sleep(10_000);
    };

    await expect(prove()).resolves.toMatchObject({ hostname: DOMAIN });

    expect(proxyCommands(test)).toEqual(["up", "restart"]);
    expect(test.asked).toEqual([]);
  });

  it("asks for the certificate again when the person tries again", async () => {
    let fixed = false;
    const { prove, test } = await arrange({
      answers: [() => {
        fixed = true;
        return "retry";
      }],
      health: (_request, { docker }) => fixed && docker.journal.some((line) => line.startsWith("proxy restart")) ? TRUSTED : UNTRUSTED,
    });
    test.docker.before = (line) => {
      if (line.startsWith("proxy restart")) test.docker.logs = "";
    };
    test.docker.logs = refusal(DOMAIN, "connection", "Timeout during connect");

    await expect(prove()).resolves.toMatchObject({ hostname: DOMAIN });

    expect(proxyCommands(test)).toEqual(["up", "up", "restart"]);
    expect(test.asked).toHaveLength(1);
  });
});

describe("a program cut off between the state and the files", () => {
  it("is repaired by the next run, and the secrets stay as they were", async () => {
    const { prove, test } = await arrange({ health: () => TRUSTED, state: { hostname: DOMAIN } });
    const before = read(test, ENV_PATH);
    await updateInstallationState(test.context.host, { hostname: "new.example.com" });

    await expect(prove()).resolves.toMatchObject({ hostname: "new.example.com" });

    expectFilesOf(test, "new.example.com");
    expect(read(test, ENV_PATH)).toBe(before.replace(`https://${DOMAIN}'`, "https://new.example.com'"));
    expect(read(test, TLS_ROUTE_PATH)).not.toContain(DOMAIN);
  });

  it("gets the files before any container starts", async () => {
    const { prove, test } = await arrange({ health: () => TRUSTED, state: sslip });
    await updateInstallationState(test.context.host, { addressKind: "domain", hostname: DOMAIN });
    const seen: string[] = [];
    test.docker.before = (line) => {
      if (/^(?:application|proxy) up/u.test(line)) seen.push(read(test, ENV_PATH), read(test, TLS_ENV_PATH));
    };

    await prove();

    expect(seen).toHaveLength(4);
    for (const text of seen) expect(text).toContain(DOMAIN);
  });

  it("does not rewrite files that are already right", async () => {
    const { prove, test } = await arrange({ health: () => TRUSTED });
    await prove();
    test.server.fileEvents.length = 0;

    await prove();

    expect(test.server.fileEvents.filter((event) => event.startsWith("write"))).toEqual([]);
  });
});

describe("somebody else's proxy", () => {
  const isRoot = ({ url }: PublicHealthRequest): boolean => new URL(url).pathname === "/";

  it("is asked by the public address, and our Traefik is never started", async () => {
    const { prove, requests, test } = await arrange({
      health: (request) => isRoot(request) ? { status: 404, tls: "trusted" } : TRUSTED, state: external,
    });

    await expect(prove()).resolves.toMatchObject(external);

    expect(test.docker.journal.filter((line) => line.startsWith("proxy "))).toEqual([]);
    expect(test.docker.changes).toEqual([expect.stringMatching(/^application up .*edge$/u)]);
    expect(requests.every(({ connectTo }) => connectTo === undefined)).toBe(true);
    expect(() => read(test, TLS_COMPOSE_PATH)).toThrow("ENOENT");
  });

  it("gets a moment until it finds the new container", async () => {
    let calls = 0;
    const { prove, test } = await arrange({
      health: (request) => isRoot(request) && ++calls > 2 ? { status: 404, tls: "trusted" } : TRUSTED, state: external,
    });

    await expect(prove()).resolves.toMatchObject(external);
    expect(test.asked).toEqual([]);
  });

  it.each([502, 503, 504])("that answers %i by itself does not pass, whatever certificate it has", async (status) => {
    const { prove, test } = await arrange({ answers: ["stop"], health: () => ({ status, tls: "trusted" }), state: external });

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });

    expect(test.failures).toEqual(["OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED"]);
    // Our own IP needs ports 80 and 443, and those belong to another program here.
    expect(test.asked[0]?.options).not.toContain("ip");
    await expect(readInstallationState(test.context.host)).resolves.toMatchObject({
      ...external, lastError: { code: "OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED" },
    });
  });

  it("that checks the assistant itself is believed when the person says it is right", async () => {
    // Its own health check fails until the assistant runs, so it answers 503 to everything here.
    const { prove } = await arrange({ answers: ["trust"], health: () => ({ status: 503, tls: "trusted" }), state: external });

    await expect(prove()).resolves.toMatchObject(external);
  });

  it("that breaks the connection does not pass either", async () => {
    const { prove, test } = await arrange({
      answers: ["stop"], health: (request) => isRoot(request) ? { error: "ECONNRESET", tls: "none" } : TRUSTED, state: external,
    });

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });
    expect(test.failures).toEqual(["OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED"]);
  });

  it("does not move to the IP address by itself: its ports are taken", async () => {
    const { prove, test } = await arrange({
      answers: ["stop"], health: () => UNTRUSTED, state: { ...sslip, tlsMode: "external" },
    });
    test.docker.logs = refusal(SSLIP, "rateLimited", SHARED_QUOTA);

    await expect(prove()).rejects.toMatchObject({ code: CANCELLED_CODE });
    expect(test.failures).toEqual(["OSINARA_INSTALL_HTTPS_UNTRUSTED"]);
  });
});
