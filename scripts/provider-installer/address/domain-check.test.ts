/**
 * Custom domain tests.
 *
 * Constructs covered:
 * - `checkCustomDomain`: which obstacle is reported for which DNS answers, and whether it is worth
 *   checking the same name again.
 * - `createDomainResolver`: finding the zone of a name and its own DNS servers.
 */
import { describe, expect, it } from "vitest";

import { checkCustomDomain } from "./domain-check.js";
import { createDomainResolver, type DnsObserver, type DomainResolver } from "./domain-resolver.js";

const SERVER = "8.8.4.4";
const OTHER = "9.9.9.9";

interface Records {
  readonly a?: readonly string[];
  readonly aaaa?: readonly string[];
  readonly cname?: readonly string[];
  readonly ns?: readonly string[];
}
type Answers = Readonly<Record<string, Records>> | "ESERVFAIL" | "ETIMEOUT";

function dnsError(code: string): Error {
  return Object.assign(new Error(`query ${code}`), { code });
}

/** One DNS server with a fixed set of records; a string makes every question fail with that code. */
function observer(id: string, answers: Answers): DnsObserver {
  const read = (field: keyof Records) => async (hostname: string): Promise<readonly string[]> => {
    if (typeof answers === "string") throw dnsError(answers);
    const name = answers[hostname];
    if (name === undefined) throw dnsError("ENOTFOUND");
    const records = name[field];
    if (records === undefined) throw dnsError("ENODATA");
    return records;
  };
  return { id, resolve4: read("a"), resolve6: read("aaaa"), resolveCname: read("cname"), resolveNs: read("ns") };
}

const NAME = "bot.example.com";
const here: Answers = { [NAME]: { a: [SERVER] } };
const nowhere: Answers = {};

function resolver(input: { local?: Answers; outside: readonly Answers[]; zone?: readonly Answers[] }): DomainResolver {
  return {
    findZone: async () => input.zone === undefined
      ? null
      : { name: "example.com", servers: input.zone.map((answers, index) => observer(`ns${index}`, answers)) },
    local: observer("local", input.local ?? "ETIMEOUT"),
    publicObservers: input.outside.map((answers, index) => observer(`public${index}`, answers)),
  };
}

const check = (dns: DomainResolver, input = NAME, ownIpv6?: readonly string[]) =>
  checkCustomDomain({ input, ...(ownIpv6 === undefined ? {} : { ownIpv6 }), publicIpv4: SERVER, resolver: dns });

describe("checkCustomDomain", () => {
  it("accepts a name that leads here for its own DNS servers and for everyone else", async () => {
    await expect(check(resolver({ outside: [here, here], zone: [here, here] }), `https://${NAME.toUpperCase()}/start`))
      .resolves.toEqual({ hostname: NAME, ok: true });
  });

  it("does not ask DNS about something that is not a domain", async () => {
    const silent = resolver({ outside: [] });
    await expect(check({ ...silent, findZone: async () => { throw new Error("asked"); } }, "просто текст"))
      .resolves.toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_HOSTNAME_INVALID", ok: false, retryable: false });
  });

  it("names the record to create when there is none", async () => {
    const result = await check(resolver({ outside: [nowhere, nowhere], zone: [nowhere] }));
    expect(result).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_MISSING", ok: false, retryable: true });
    expect(result).toHaveProperty("hint", expect.stringContaining(SERVER));
    expect(result).toHaveProperty("hint", expect.stringContaining("«bot»"));
  });

  it("names the wrong address and the right one", async () => {
    const wrong: Answers = { [NAME]: { a: [OTHER] } };
    const result = await check(resolver({ outside: [wrong, wrong], zone: [wrong] }));
    expect(result).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH", retryable: true });
    expect(result).toHaveProperty("message", expect.stringContaining(OTHER));
    expect(result).toHaveProperty("hint", expect.stringContaining(SERVER));
  });

  it("does not accept a name that leads here and to another server at once", async () => {
    const both: Answers = { [NAME]: { a: [SERVER, OTHER] } };
    await expect(check(resolver({ outside: [both], zone: [both] })))
      .resolves.toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH" });
  });

  it("recognises Cloudflare's proxy instead of calling it a wrong address", async () => {
    const proxied: Answers = { [NAME]: { a: ["104.21.5.7", "172.67.1.2"], aaaa: ["2606:4700::1"] } };
    const result = await check(resolver({ outside: [proxied], zone: [proxied] }));
    expect(result).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_CLOUDFLARE" });
    expect(result).toHaveProperty("hint", expect.stringContaining("DNS only"));
  });

  it("asks for both corrections at once when the IPv6 record is wrong too", async () => {
    const wrong: Answers = { [NAME]: { a: [OTHER], aaaa: ["2001:db8::1"] } };
    await expect(check(resolver({ outside: [wrong], zone: [wrong] }))).resolves.toMatchObject({
      code: "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH", hint: expect.stringContaining("2001:db8::1"),
    });
  });

  it("asks to delete an IPv6 record of another server and keeps one of this server", async () => {
    const dual: Answers = { [NAME]: { a: [SERVER], aaaa: ["2001:db8:0:0::1"] } };
    const dns = resolver({ outside: [dual], zone: [dual] });
    await expect(check(dns)).resolves.toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_IPV6" });
    await expect(check(dns, NAME, ["2001:db8::1"])).resolves.toMatchObject({ ok: true });
  });

  it.each([
    ["public servers still remember that the name did not exist", { outside: [here, nowhere], zone: [here] }],
    ["public servers still remember the old address", { outside: [{ [NAME]: { a: [OTHER] } }], zone: [here] }],
    ["the domain's own servers have not agreed yet", { outside: [here], zone: [here, nowhere] }],
    ["public servers still give a deleted IPv6 record", {
      outside: [{ [NAME]: { a: [SERVER], aaaa: ["2001:db8::1"] } }], zone: [here],
    }],
  ] as const)("asks to wait when %s", async (_case, dns) => {
    await expect(check(resolver(dns))).resolves.toMatchObject({
      code: "OSINARA_INSTALL_CUSTOM_DNS_PENDING", ok: false, retryable: true,
    });
  });

  it("asks to delete an alias first, because an address next to it is not accepted", async () => {
    const parked: Answers = { [NAME]: { a: [OTHER], cname: ["parking.example.net"] } };
    const result = await check(resolver({ outside: [parked], zone: [parked] }));
    expect(result).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH" });
    expect(result).toHaveProperty("hint", expect.stringContaining("CNAME"));
    expect(result).toHaveProperty("hint", expect.stringContaining(SERVER));
  });

  it("trusts public servers about an alias whose address lives in another zone", async () => {
    const alias: Answers = { [NAME]: { cname: ["home.example.net"] } };
    await expect(check(resolver({ outside: [here, here], zone: [alias] }))).resolves.toMatchObject({ ok: true });
  });

  it("uses the server's own DNS when its network lets no other through", async () => {
    await expect(check(resolver({ local: here, outside: ["ETIMEOUT", "ETIMEOUT"] })))
      .resolves.toMatchObject({ ok: true });
  });

  it("tells silence of all servers from a domain whose own servers are broken", async () => {
    const silent = await check(resolver({ outside: ["ETIMEOUT", "ETIMEOUT"] }));
    const broken = await check(resolver({ local: "ESERVFAIL", outside: ["ESERVFAIL", "ETIMEOUT"], zone: ["ETIMEOUT"] }));
    expect(silent).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_LOOKUP_FAILED", retryable: true });
    expect(broken).toMatchObject({ code: "OSINARA_INSTALL_CUSTOM_DNS_BROKEN", retryable: true });
    expect(silent).toHaveProperty("cause.message", expect.stringContaining("ETIMEOUT"));
  });
});

describe("createDomainResolver", () => {
  it("finds the zone above a name and asks its servers by their addresses", async () => {
    const world: Answers = {
      "example.com": { ns: ["ns1.example.net", "ns2.example.net"] },
      "ns1.example.net": { a: ["192.0.2.1"] },
      "ns2.example.net": { a: ["192.0.2.2"] },
    };
    const asked: (string | null)[] = [];
    const zone = await createDomainResolver((id, address) => {
      asked.push(address);
      return observer(id, id === "1.1.1.1" ? "ETIMEOUT" : world);
    }).findZone("a.bot.example.com");

    expect(zone?.name).toBe("example.com");
    expect(zone?.servers.map(({ id }) => id)).toEqual(["192.0.2.1", "192.0.2.2"]);
    expect(asked).toEqual([null, "1.1.1.1", "8.8.8.8", "192.0.2.1", "192.0.2.2"]);
  });

  it("looks past an alias, whose servers are those of the domain it leads to", async () => {
    const world: Answers = {
      [NAME]: { cname: ["shop.example.net"], ns: ["ns.example.net"] },
      "example.com": { ns: ["ns1.example.com"] },
      "ns.example.net": { a: ["192.0.2.7"] },
      "ns1.example.com": { a: ["192.0.2.1"] },
    };
    await expect(createDomainResolver((id) => observer(id, world)).findZone(NAME))
      .resolves.toMatchObject({ name: "example.com", servers: [{ id: "192.0.2.1" }] });
  });

  it("never treats the servers of a top-level domain as the domain's own", async () => {
    const world: Answers = { com: { ns: ["a.gtld-servers.net"] }, "a.gtld-servers.net": { a: ["192.0.2.9"] } };
    await expect(createDomainResolver((id) => observer(id, world)).findZone(NAME)).resolves.toBeNull();
    await expect(createDomainResolver((id) => observer(id, "ETIMEOUT")).findZone(NAME)).resolves.toBeNull();
  });
});
