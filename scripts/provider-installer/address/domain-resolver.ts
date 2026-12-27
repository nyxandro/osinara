/**
 * What the internet knows about a domain: its own DNS servers and the public ones people use.
 *
 * Exports:
 * - `DnsObserver`: one DNS server that can be asked directly.
 * - `DomainResolver`: the observers `checkCustomDomain` compares.
 * - `createDomainResolver`: the real ones over `node:dns`.
 * - `isMissingRecord`: a definite "there is no such record", unlike a server that could not answer.
 * - `askInTurn`: the first definite answer of several observers.
 *
 * The domain's own servers know a change at once; public ones repeat their remembered answer until it
 * expires. Comparing the two tells "not updated yet" from "entered wrong".
 */
import { Resolver } from "node:dns/promises";

const QUERY_TIMEOUT_MS = 2_500;
const QUERY_TRIES = 2;
/** More servers of one zone say the same and only make the check slower. */
const MAXIMUM_ZONE_SERVERS = 4;
const PUBLIC_DNS_SERVERS = ["1.1.1.1", "8.8.8.8"] as const;

export interface DnsObserver {
  readonly id: string;
  readonly resolve4: (hostname: string) => Promise<readonly string[]>;
  readonly resolve6: (hostname: string) => Promise<readonly string[]>;
  readonly resolveCname: (hostname: string) => Promise<readonly string[]>;
  readonly resolveNs: (hostname: string) => Promise<readonly string[]>;
}

export interface DomainZone {
  readonly name: string;
  readonly servers: readonly DnsObserver[];
}

export interface DomainResolver {
  /** The zone the name lives in with its own DNS servers; null when they could not be found. */
  readonly findZone: (hostname: string) => Promise<DomainZone | null>;
  /** The DNS this server is configured with; asked when its network lets no other DNS through. */
  readonly local: DnsObserver;
  readonly publicObservers: readonly DnsObserver[];
}

type Observe = (id: string, address: string | null) => DnsObserver;

export function isMissingRecord(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENODATA" || error.code === "ENOTFOUND");
}

/** Null address: the servers from the system settings. */
const observeWithNode: Observe = (id, address) => {
  const resolver = new Resolver({ timeout: QUERY_TIMEOUT_MS, tries: QUERY_TRIES });
  if (address !== null) resolver.setServers([address]);
  return {
    id,
    resolve4: (hostname) => resolver.resolve4(hostname),
    resolve6: (hostname) => resolver.resolve6(hostname),
    resolveCname: (hostname) => resolver.resolveCname(hostname),
    resolveNs: (hostname) => resolver.resolveNs(hostname),
  };
};

/** The first definite answer in order; an empty list is one too. Null when nobody could answer. */
export async function askInTurn(
  observers: readonly DnsObserver[],
  ask: (observer: DnsObserver) => Promise<readonly string[]>,
): Promise<readonly string[] | null> {
  for (const observer of observers) {
    try {
      return await ask(observer);
    } catch (error) {
      if (isMissingRecord(error)) return [];
    }
  }
  return null;
}

export function createDomainResolver(observe: Observe = observeWithNode): DomainResolver {
  const local = observe("local", null);
  const publicObservers = PUBLIC_DNS_SERVERS.map((address) => observe(address, address));
  const everyone = [...publicObservers, local];

  return {
    findZone: async (hostname) => {
      const labels = hostname.split(".");
      // The last label alone is the registry's zone: its servers do not know the records of a domain.
      for (let start = 0; labels.length - start >= 2; start += 1) {
        const name = labels.slice(start).join(".");
        const serverNames = await askInTurn(everyone, (observer) => observer.resolveNs(name));
        if (serverNames === null) return null;
        if (serverNames.length === 0) continue;
        // Behind an alias (CNAME) the answer names the servers of the domain it leads to.
        const alias = await askInTurn(everyone, (observer) => observer.resolveCname(name));
        if (alias !== null && alias.length > 0) continue;
        const addresses = await Promise.all(serverNames.slice(0, MAXIMUM_ZONE_SERVERS).map(async (serverName) =>
          (await askInTurn(everyone, (observer) => observer.resolve4(serverName)))?.[0]));
        const known = addresses.filter((address): address is string => address !== undefined);
        return { name, servers: known.map((address) => observe(address, address)) };
      }
      return null;
    },
    local,
    publicObservers,
  };
}
