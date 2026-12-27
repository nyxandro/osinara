/**
 * The question about the address.
 *
 * Constructs covered:
 * - `askAddress` with free ports: without a domain, a right one, one whose record is not ready yet.
 * - `askAddress` with taken ports: the owner's proxy is proven, checked again without retyping, and left
 *   when the ports become free.
 *
 * The probe of a real proxy listens on Osinara's own port and has tests of its own, so it is replaced here.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DnsObserver, DomainResolver } from "../address/domain-resolver.js";
import { CANCELLED_CODE, InstallerError } from "../errors.js";
import { probeExternalProxy } from "../external-proxy-probe.js";
import { describePorts, INSTALLER_PORTS, type PortListener } from "../preflight/host-ports.js";
import { askAddress, ipAddress } from "./address-question.js";
import { createTestContext, PUBLIC_IPV4, type Answer, type TestContext } from "./install-context.test-support.js";

vi.mock("../external-proxy-probe.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../external-proxy-probe.js")>(), probeExternalProxy: vi.fn(),
}));
const probe = vi.mocked(probeExternalProxy);

const SSLIP = "46-4-10-20.sslip.io";
const NGINX: readonly PortListener[] = [80, 443].map((port) => ({ address: "0.0.0.0", pid: 7, port, processName: "nginx" }));
const MISROUTED = "OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED";

/** IPv4 addresses by name; a missing name has no record. */
function dns(records: ReadonlyMap<string, readonly string[]>): DomainResolver {
  const observer: DnsObserver = {
    id: "dns",
    resolve4: async (hostname) => records.get(hostname) ?? [],
    resolve6: async () => [],
    resolveCname: async () => [],
    resolveNs: async () => [],
  };
  return { findZone: async () => null, local: observer, publicObservers: [observer] };
}

interface Scenario {
  readonly answers: readonly Answer[];
  /** Who holds the ports at each look; the last one repeats. */
  readonly ports?: readonly (readonly PortListener[])[];
  readonly records?: ReadonlyMap<string, readonly string[]>;
}

function ask({ answers, ports = [[]], records = new Map() }: Scenario): TestContext & {
  readonly looks: () => number; readonly result: ReturnType<typeof askAddress>;
} {
  const test = createTestContext({ answers, domainResolver: dns(records) });
  let looks = 0;
  const readPorts = async () => describePorts(ports[Math.min(looks++, ports.length - 1)]!);
  return { ...test, looks: () => looks, result: askAddress(test.context, { publicIpv4: PUBLIC_IPV4, readPorts }) };
}

const typed = ({ asked }: TestContext): number => asked.filter(({ kind }) => kind === "text").length;

beforeEach(() => void probe.mockReset());

it("a bare IP is served by Osinara itself", () => {
  expect(ipAddress(PUBLIC_IPV4)).toEqual({ hostname: PUBLIC_IPV4, kind: "ip", tlsMode: "managed" });
});

describe("with free ports", () => {
  it("does without a domain when none is given", async () => {
    const test = ask({ answers: [""] });

    await expect(test.result).resolves.toEqual({ hostname: SSLIP, kind: "sslip", tlsMode: "managed" });
    expect(test.asked).toHaveLength(1);
    expect(probe).not.toHaveBeenCalled();
  });

  it("takes a domain that leads here, whatever is pasted around its name", async () => {
    const test = ask({
      answers: ["https://Bot.Example.com/start"], records: new Map([["bot.example.com", [PUBLIC_IPV4]]]),
    });

    await expect(test.result).resolves.toEqual({ hostname: "bot.example.com", kind: "domain", tlsMode: "managed" });
  });

  it("checks the same name again until its record appears, without retyping", async () => {
    const records = new Map<string, readonly string[]>();
    const test = ask({ answers: ["bot.example.com", "retry", () => {
      records.set("bot.example.com", [PUBLIC_IPV4]);
      return "";
    }], records });

    await expect(test.result).resolves.toMatchObject({ hostname: "bot.example.com", kind: "domain" });
    expect(typed(test)).toBe(1);
    expect(test.failures).toEqual(["OSINARA_INSTALL_CUSTOM_DNS_MISSING", "OSINARA_INSTALL_CUSTOM_DNS_MISSING"]);
    expect(test.asked.at(-1)?.defaultValue).toBe("retry");
  });

  it("never accepts a domain of another server", async () => {
    const test = ask({ answers: ["bot.example.com", "none"], records: new Map([["bot.example.com", ["203.0.113.9"]]]) });

    await expect(test.result).resolves.toMatchObject({ hostname: SSLIP, kind: "sslip" });
    expect(test.failures).toEqual(["OSINARA_INSTALL_CUSTOM_DNS_MISMATCH"]);
  });

  it("asks for another name instead of checking an impossible one again", async () => {
    const test = ask({
      answers: ["my bot", "", "bot.example.com"], records: new Map([["bot.example.com", [PUBLIC_IPV4]]]),
    });

    await expect(test.result).resolves.toMatchObject({ hostname: "bot.example.com" });
    expect(test.asked[1]).toMatchObject({ defaultValue: "other", options: ["other", "none"] });
  });

  it("keeps a secret pasted by mistake out of the log", async () => {
    const test = ask({ answers: ["sk-or-v1-secret", "none"] });

    await test.result;

    expect(test.redacted).toContain("sk-or-v1-secret");
  });
});

describe("with taken ports", () => {
  it("proves that the owner's proxy passes requests to Osinara's port", async () => {
    probe.mockResolvedValue("forwarding");
    const test = ask({ answers: ["external", "bot.example.com"], ports: [NGINX] });

    await expect(test.result).resolves.toEqual({ hostname: "bot.example.com", kind: "domain", tlsMode: "external" });
    expect(probe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ hostname: "bot.example.com", listenPort: INSTALLER_PORTS.edge }),
    );
  });

  it("one taken port is enough to ask", async () => {
    probe.mockResolvedValue("forwarding");
    const test = ask({ answers: ["external", ""], ports: [NGINX.slice(1)] });

    await expect(test.result).resolves.toEqual({ hostname: SSLIP, kind: "sslip", tlsMode: "external" });
  });

  it("goes on with a proxy that has nobody to pass requests to yet", async () => {
    probe.mockResolvedValue("upstream-missing");
    const test = ask({ answers: ["external", "bot.example.com"], ports: [NGINX] });

    await expect(test.result).resolves.toMatchObject({ tlsMode: "external" });
    expect(test.failures).toEqual([]);
  });

  it("checks a corrected proxy again without retyping, or another name", async () => {
    const refused = new InstallerError(MISROUTED, "не туда");
    probe.mockRejectedValueOnce(refused).mockRejectedValueOnce(refused).mockResolvedValueOnce("forwarding");
    const test = ask({ answers: ["external", "bot.example.com", "", "other", "new.example.com"], ports: [NGINX] });

    await expect(test.result).resolves.toMatchObject({ hostname: "new.example.com", tlsMode: "external" });
    expect(probe.mock.calls.map(([{ hostname }]) => hostname)).toEqual(["bot.example.com", "bot.example.com", "new.example.com"]);
    expect(test.failures).toEqual([MISROUTED, MISROUTED]);
  });

  it("asks for the name again before any check when it cannot be a name", async () => {
    probe.mockResolvedValue("forwarding");
    const test = ask({ answers: ["external", "my bot", "bot.example.com"], ports: [NGINX] });

    await expect(test.result).resolves.toMatchObject({ hostname: "bot.example.com" });
    expect(probe).toHaveBeenCalledTimes(1);
  });

  it("serves HTTPS itself once the ports are free, looking at them and not believing words", async () => {
    probe.mockRejectedValue(new InstallerError(MISROUTED, "не туда"));
    const test = ask({ answers: ["external", "bot.example.com", "ports", "retry", ""], ports: [NGINX, NGINX, []] });

    await expect(test.result).resolves.toEqual({ hostname: SSLIP, kind: "sslip", tlsMode: "managed" });
    expect(test.looks()).toBe(3);
  });

  it.each([[["stop"]], [["external", "bot.example.com", "stop"]]])("can be left for later: %j", async (answers) => {
    probe.mockRejectedValue(new InstallerError(MISROUTED, "не туда"));
    const test = ask({ answers, ports: [NGINX] });

    await expect(test.result).rejects.toMatchObject({ code: CANCELLED_CODE });
  });

  it("does not turn an error of the program into a question", async () => {
    const bug = new TypeError("bug");
    probe.mockRejectedValue(bug);
    const test = ask({ answers: ["external", "bot.example.com"], ports: [NGINX] });

    await expect(test.result).rejects.toBe(bug);
  });
});
