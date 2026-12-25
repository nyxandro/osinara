/**
 * Public IPv4 discovery tests.
 *
 * Constructs covered:
 * - `discoverPublicIpv4`: agreement of independent sources, absent witnesses, IPv6-only servers.
 * - `normalizeSslipHostname`: the canonical free name.
 */
import type { networkInterfaces } from "node:os";

import { describe, expect, it } from "vitest";

import type { PublicIpv4Source } from "../contracts.js";
import { discoverPublicIpv4, normalizeSslipHostname } from "./public-ip.js";

type Interfaces = ReturnType<typeof networkInterfaces>;

function systemError(code: string): Error {
  return new TypeError("fetch failed", { cause: Object.assign(new Error(`connect ${code}`), { code }) });
}

function sources(...answers: (Error | string)[]): PublicIpv4Source[] {
  return answers.map((answer, index) => ({
    id: `source${index}`,
    observe: async () => {
      if (answer instanceof Error) throw answer;
      return answer;
    },
  }));
}

const IPV6_ONLY = (): Interfaces => ({
  docker0: [{ address: "172.17.0.1", cidr: null, family: "IPv4", internal: false, mac: "", netmask: "" }],
  eth0: [{ address: "2a01:4f8::1", cidr: null, family: "IPv6", internal: false, mac: "", netmask: "", scopeid: 0 }],
});

describe("discoverPublicIpv4", () => {
  it("needs only two witnesses, so one blocked site changes nothing", async () => {
    await expect(discoverPublicIpv4(sources(" 8.8.8.8\n", systemError("ETIMEDOUT"), "8.8.8.8"))).resolves.toBe("8.8.8.8");
    await expect(discoverPublicIpv4(sources("8.8.8.8", "<html>Доступ ограничен</html>", "8.8.8.8"))).resolves.toBe("8.8.8.8");
  });

  it("does not choose between contradicting witnesses", async () => {
    await expect(discoverPublicIpv4(sources("8.8.8.8", "1.1.1.1", "8.8.8.8")))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_PUBLIC_IP_DISAGREEMENT" });
  });

  it("keeps the reason of every silent source for the log", async () => {
    await expect(discoverPublicIpv4(sources("8.8.8.8", systemError("ETIMEDOUT"), "blocked"))).rejects.toMatchObject({
      cause: { errors: [{ message: expect.stringContaining("source1") }, { message: expect.stringContaining("blocked") }] },
      code: "OSINARA_INSTALL_PUBLIC_IP_EVIDENCE_INSUFFICIENT",
    });
  });

  it("tells an IPv6-only server from one without a working network", async () => {
    const unreachable = sources(systemError("ENETUNREACH"), "2a01:4f8::1", systemError("ENETUNREACH"));
    await expect(discoverPublicIpv4(unreachable, IPV6_ONLY))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_PUBLIC_IPV4_MISSING" });
    await expect(discoverPublicIpv4(unreachable, () => ({})))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_PUBLIC_IP_EVIDENCE_INSUFFICIENT" });
    await expect(discoverPublicIpv4(sources(systemError("ENETUNREACH"), systemError("ETIMEDOUT")), IPV6_ONLY))
      .rejects.toMatchObject({ code: "OSINARA_INSTALL_PUBLIC_IP_EVIDENCE_INSUFFICIENT" });
  });

  it.each(["192.168.1.10", "10.0.0.1", "100.64.0.1", "172.31.255.255", "203.0.113.7", "169.254.1.1"])(
    "refuses the non-public address %s",
    async (address) => {
      await expect(discoverPublicIpv4(sources(address, address)))
        .rejects.toMatchObject({ code: "OSINARA_INSTALL_PUBLIC_IP_INVALID" });
    },
  );

  it("does not count one site twice", async () => {
    const [site] = sources("8.8.8.8");
    await expect(discoverPublicIpv4([site!, site!])).rejects.toThrow("distinct");
  });
});

describe("normalizeSslipHostname", () => {
  it("writes the address with hyphens", () => {
    expect(normalizeSslipHostname("8.8.4.4")).toBe("8-8-4-4.sslip.io");
    expect(() => normalizeSslipHostname("10.0.0.1")).toThrow("OSINARA_INSTALL_PUBLIC_IP_INVALID");
  });
});
