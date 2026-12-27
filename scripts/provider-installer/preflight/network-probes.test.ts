/**
 * Reaching the services Osinara depends on.
 *
 * Constructs covered:
 * - Any HTTP answer is enough; one repeated request forgives a single failure.
 * - One dead host against a server without DNS, without a network, or with a wrong clock.
 * - Error codes hidden in causes and in the aggregate of several addresses.
 */
import { describe, expect, it } from "vitest";

import { probeNetwork } from "./network-probes.js";

const NOW = new Date("2026-12-24T22:31:07Z");

function failure(code: string): Error {
  return new TypeError("fetch failed", { cause: Object.assign(new Error("inner"), { code }) });
}

/** `answer` decides per host and attempt (from 1): a status, or an error to fail with. */
function network(answer: (host: string, attempt: number) => Error | number): {
  readonly attempts: Map<string, number>;
  readonly probe: () => ReturnType<typeof probeNetwork>;
} {
  const attempts = new Map<string, number>();
  const fetchStub: typeof fetch = async (input) => {
    const { host } = new URL(String(input));
    const attempt = (attempts.get(host) ?? 0) + 1;
    attempts.set(host, attempt);
    const outcome = answer(host, attempt);
    if (outcome instanceof Error) throw outcome;
    return new Response(null, { status: outcome });
  };
  return { attempts, probe: () => probeNetwork({ fetch: fetchStub, now: () => NOW, timeoutMs: 1_000 }) };
}

async function verdicts(answer: (host: string, attempt: number) => Error | number): Promise<string[]> {
  return (await network(answer).probe()).findings.map((finding) => `${finding.severity} ${finding.code}`);
}

describe("probeNetwork", () => {
  it("accepts any HTTP answer from the six services", async () => {
    const { attempts, probe } = network((host) => (host === "ghcr.io" ? 405 : host === "api.telegram.org" ? 302 : 503));
    const report = await probe();

    expect(report.findings).toEqual([]);
    expect([...attempts.keys()].sort()).toEqual([
      "acme-v02.api.letsencrypt.org", "api.telegram.org", "ghcr.io", "github.com", "huggingface.co", "registry-1.docker.io",
    ]);
    expect([...attempts.values()]).toEqual([1, 1, 1, 1, 1, 1]);
  });

  it("asks a failed host exactly once more", async () => {
    const recovered = network((host, attempt) => (host === "ghcr.io" && attempt === 1 ? failure("ECONNRESET") : 200));
    expect((await recovered.probe()).findings).toEqual([]);
    expect(recovered.attempts.get("ghcr.io")).toBe(2);

    const dead = network((host) => (host === "ghcr.io" ? failure("ECONNRESET") : 200));
    expect((await dead.probe()).findings).toHaveLength(1);
    expect(dead.attempts.get("ghcr.io")).toBe(2);
  });

  it.each([
    ["github.com", "block OSINARA_NETWORK_GITHUB_UNREACHABLE"],
    ["ghcr.io", "block OSINARA_NETWORK_GHCR_UNREACHABLE"],
    ["registry-1.docker.io", "confirm OSINARA_NETWORK_DOCKER_HUB_UNREACHABLE"],
    ["huggingface.co", "confirm OSINARA_NETWORK_HUGGINGFACE_UNREACHABLE"],
    ["api.telegram.org", "block OSINARA_NETWORK_TELEGRAM_UNREACHABLE"],
    ["acme-v02.api.letsencrypt.org", "confirm OSINARA_NETWORK_LETSENCRYPT_UNREACHABLE"],
  ])("explains the loss of %s alone", async (dead, verdict) => {
    const timeout = new DOMException("The operation was aborted due to timeout", "TimeoutError");
    expect(await verdicts((host) => (host === dead ? timeout : 200))).toEqual([verdict]);
    // A name that is not found is this host's trouble while other names are.
    expect(await verdicts((host) => (host === dead ? failure("ENOTFOUND") : 200))).toEqual([verdict]);
  });

  it("explains several lost hosts separately while the network works", async () => {
    expect(await verdicts((host) => (host === "github.com" ? 200 : failure("ENOTFOUND")))).toHaveLength(5);
  });

  it("finds one cause when nothing answers", async () => {
    expect(await verdicts(() => failure("EAI_AGAIN"))).toEqual(["block OSINARA_NETWORK_DNS_FAILED"]);
    expect(await verdicts(() => failure("ECONNREFUSED"))).toEqual(["block OSINARA_NETWORK_OFFLINE"]);
    expect(await verdicts((host) => failure(host === "ghcr.io" ? "ETIMEDOUT" : "ENOTFOUND")))
      .toEqual(["block OSINARA_NETWORK_OFFLINE"]);
  });

  it("recognises a wrong clock and shows what the clock says", async () => {
    const { findings } = await network((host) => {
      if (host === "ghcr.io") return failure("CERT_NOT_YET_VALID");
      if (host === "github.com") return failure("CERT_HAS_EXPIRED");
      return host === "huggingface.co" ? failure("ECONNRESET") : 200;
    }).probe();

    expect(findings.map((finding) => finding.code))
      .toEqual(["OSINARA_HOST_CLOCK_WRONG", "OSINARA_NETWORK_HUGGINGFACE_UNREACHABLE"]);
    expect(findings[0]?.message).toContain("24.12.2026 22:31");
  });

  it("looks through the errors of every address a host has", async () => {
    const both = new AggregateError([
      Object.assign(new Error("v4"), { code: "ETIMEDOUT" }), Object.assign(new Error("v6"), { code: "ENETUNREACH" }),
    ]);
    const { probes } = await network((host) =>
      (host === "ghcr.io" ? new TypeError("fetch failed", { cause: both }) : 200)).probe();

    const probe = probes.find((entry) => entry.host === "ghcr.io");
    expect(probe?.outcome).toBe("unreachable");
    expect(probe?.detail).toContain("ETIMEDOUT");
    expect(probe?.detail).toContain("ENETUNREACH");
  });
});
