/**
 * HTTPS proof tests.
 *
 * Constructs covered:
 * - `requestPublicHealth`: certificate trust and the answer are told apart, against a local TLS server.
 * - `waitForTrustedHttps`: what counts as proof, when waiting ends early, whom the question goes to.
 */
import { createServer, type Server } from "node:https";
import { createServer as createTcpServer } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { TEST_ADDRESS, TEST_CERTIFICATE, TEST_KEY } from "./certificate.test-support.js";
import {
  requestPublicHealth,
  waitForTrustedHttps,
  type PublicHealth,
  type PublicHealthRequest,
  type TrustedHttpsWait,
} from "./https-proof.js";

const LOOPBACK = "127.0.0.1";

describe("requestPublicHealth", () => {
  const servers: { close: () => unknown }[] = [];
  afterEach(() => servers.splice(0).forEach((server) => server.close()));

  async function listen<T extends Server | ReturnType<typeof createTcpServer>>(server: T): Promise<number> {
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, LOOPBACK, () => resolve()));
    return (server.address() as { port: number }).port;
  }
  const serve = async (status: number): Promise<{ hosts: (string | undefined)[]; port: number }> => {
    const hosts: (string | undefined)[] = [];
    const port = await listen(createServer({ cert: TEST_CERTIFICATE, key: TEST_KEY }, (request, response) => {
      hosts.push(request.headers.host);
      response.writeHead(status, status === 302 ? { location: "https://elsewhere.example" } : {}).end("body");
    }));
    return { hosts, port };
  };

  it("accepts our own certificate for a bare IP and names the site to the proxy", async () => {
    const { hosts, port } = await serve(404);
    await expect(requestPublicHealth({
      ca: TEST_CERTIFICATE, connectTo: LOOPBACK, url: `https://${TEST_ADDRESS}:${port}/v1/health`,
    })).resolves.toEqual({ status: 404, tls: "trusted" });
    expect(hosts).toEqual([`${TEST_ADDRESS}:${port}`]);
  });

  it("reports the answer behind a certificate it does not trust", async () => {
    const { port } = await serve(200);
    const url = `https://${TEST_ADDRESS}:${port}/v1/health`;
    await expect(requestPublicHealth({ connectTo: LOOPBACK, url }))
      .resolves.toEqual({ error: "DEPTH_ZERO_SELF_SIGNED_CERT", status: 200, tls: "untrusted" });
    await expect(requestPublicHealth({
      ca: TEST_CERTIFICATE, connectTo: LOOPBACK, url: `https://bot.example.com:${port}/v1/health`,
    })).resolves.toMatchObject({ error: "ERR_TLS_CERT_ALTNAME_INVALID", tls: "untrusted" });
  });

  it("does not follow a redirect to another site", async () => {
    const { port } = await serve(302);
    await expect(requestPublicHealth({
      ca: TEST_CERTIFICATE, connectTo: LOOPBACK, url: `https://${TEST_ADDRESS}:${port}/`,
    })).resolves.toMatchObject({ status: 302 });
  });

  it("answers for a closed port, a silent server and a server without encryption", async () => {
    const closed = await listen(createTcpServer());
    await new Promise<void>((resolve) => (servers.pop() as ReturnType<typeof createTcpServer>).close(() => resolve()));
    const silent = await listen(createTcpServer(() => undefined));
    const plain = await listen(createTcpServer((socket) => socket.end("HTTP/1.1 400 Bad Request\r\n\r\n")));

    const ask = (port: number) => requestPublicHealth({ timeoutMs: 200, url: `https://${LOOPBACK}:${port}/` });
    await expect(ask(closed)).resolves.toMatchObject({ error: "ECONNREFUSED", tls: "none" });
    await expect(ask(silent)).resolves.toMatchObject({ error: "ETIMEDOUT", tls: "none" });
    await expect(ask(plain)).resolves.toMatchObject({ error: expect.stringMatching(/\S/u), tls: "none" });
  });
});

describe("waitForTrustedHttps", () => {
  const NOTHING: PublicHealth = { error: "ECONNREFUSED", tls: "none" };
  const DEFAULT_CERTIFICATE: PublicHealth = { error: "DEPTH_ZERO_SELF_SIGNED_CERT", status: 404, tls: "untrusted" };
  const TRUSTED_WITHOUT_APP: PublicHealth = { status: 502, tls: "trusted" };
  const HEALTHY: PublicHealth = { status: 200, tls: "trusted" };
  const refusal = (time: string): string => JSON.stringify({
    domains: ["bot.example.com"],
    error: "acme: error: 400 :: urn:ietf:params:acme:error:connection :: 8.8.4.4: Connection refused",
    level: "error",
    message: "Unable to obtain ACME certificate for domains",
    time,
  });

  function wait(answers: readonly PublicHealth[], overrides: Partial<TrustedHttpsWait> = {}) {
    let now = Date.parse("2026-12-24T19:00:00Z");
    const requests: PublicHealthRequest[] = [];
    const waits: PublicHealth[] = [];
    const result = waitForTrustedHttps({
      attemptStartedAt: new Date(now),
      clock: () => new Date(now),
      expect: "any-response",
      hostname: "bot.example.com",
      onWait: ({ last }) => waits.push(last),
      readProxyLogs: async () => "",
      requestHealth: async (request) => {
        requests.push(request);
        return answers[Math.min(requests.length, answers.length) - 1]!;
      },
      sleep: async (milliseconds) => { now += milliseconds; },
      timeoutMs: 60_000,
      ...overrides,
    });
    return { requests, result, waits };
  }

  it("takes any answer behind a trusted certificate as proof before Osinara has started", async () => {
    const { result, waits } = wait([NOTHING, DEFAULT_CERTIFICATE, TRUSTED_WITHOUT_APP]);
    await expect(result).resolves.toEqual({ ok: true });
    expect(waits).toEqual([NOTHING, DEFAULT_CERTIFICATE]);
  });

  it("waits for Osinara itself when it should be running", async () => {
    await expect(wait([TRUSTED_WITHOUT_APP, HEALTHY], { expect: "healthy" }).result).resolves.toEqual({ ok: true });
    await expect(wait([TRUSTED_WITHOUT_APP], { expect: "healthy" }).result)
      .resolves.toMatchObject({ failure: { kind: "unhealthy", last: { status: 502 } }, ok: false });
  });

  it("ends as soon as Let's Encrypt has refused, with its reason", async () => {
    const { requests, result } = wait([DEFAULT_CERTIFICATE], { readProxyLogs: async () => refusal("2026-12-24T19:00:02Z") });
    await expect(result).resolves.toMatchObject({
      failure: { acme: { kind: "port-closed" }, code: "OSINARA_INSTALL_ACME_PORT_CLOSED", kind: "certificate-refused" },
      ok: false,
    });
    expect(requests).toHaveLength(1);
  });

  it("ignores a refusal of an earlier attempt and one that a certificate has overtaken", async () => {
    const earlier = async (): Promise<string> => refusal("2026-12-24T18:59:00Z");
    await expect(wait([DEFAULT_CERTIFICATE, TRUSTED_WITHOUT_APP], { readProxyLogs: earlier }).result)
      .resolves.toEqual({ ok: true });
    const current = async (): Promise<string> => refusal("2026-12-24T19:00:02Z");
    await expect(wait([TRUSTED_WITHOUT_APP], { readProxyLogs: current }).result).resolves.toEqual({ ok: true });
  });

  it("asks our own proxy on the server and someone else's by its public address", async () => {
    const own = wait([HEALTHY]);
    const foreign = wait([HEALTHY], { readProxyLogs: null });
    await Promise.all([own.result, foreign.result]);
    expect(own.requests).toMatchObject([{ connectTo: LOOPBACK, url: "https://bot.example.com/v1/health" }]);
    expect(foreign.requests[0]?.connectTo).toBeUndefined();
  });

  it.each([
    [NOTHING, "no-answer"],
    [DEFAULT_CERTIFICATE, "untrusted"],
  ] as const)("names the last obstacle when time is up: %j", async (last, kind) => {
    for (const readProxyLogs of [null, async () => ""]) {
      const { result } = wait([last], { readProxyLogs });
      await expect(result).resolves.toMatchObject({
        failure: { cause: { message: expect.stringContaining(last.error!) }, kind, last },
        ok: false,
      });
    }
  });
});
