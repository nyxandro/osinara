/**
 * Whether a person's own domain leads to this server and nowhere else.
 *
 * Exports:
 * - `checkCustomDomain`: the DNS name ready for use, or one explained obstacle. An ordinary mismatch is
 *   an answer, not an exception, so the wizard can offer to check again.
 *
 * Key constructs:
 * - The domain's own DNS servers decide what is entered; public ones decide whether it has spread.
 * - IPv6 records matter although Telegram ignores them: Let's Encrypt prefers IPv6 and would knock on
 *   whatever server the record names.
 */
import { BlockList, isIP } from "node:net";

import { connectionErrorCodes } from "./connection-error.js";
import { normalizeDomainInput, readableDomain, type DomainProblem } from "./domain-name.js";
import { askInTurn, isMissingRecord, type DnsObserver, type DomainResolver, type DomainZone } from "./domain-resolver.js";

export interface DomainCheckInput {
  readonly input: string;
  /** Public IPv6 addresses of this very server, if it has any; every other AAAA record is foreign. */
  readonly ownIpv6?: readonly string[];
  readonly publicIpv4: string;
  readonly resolver: DomainResolver;
}

export type DomainCheck = DomainProblem | { readonly hostname: string; readonly ok: true };

/** https://www.cloudflare.com/ips-v4, 2026-12-24. The list changes about once in several years. */
const CLOUDFLARE_IPV4_RANGES: readonly (readonly [string, number])[] = [
  ["103.21.244.0", 22],
  ["103.22.200.0", 22],
  ["103.31.4.0", 22],
  ["104.16.0.0", 13],
  ["104.24.0.0", 14],
  ["108.162.192.0", 18],
  ["131.0.72.0", 22],
  ["141.101.64.0", 18],
  ["162.158.0.0", 15],
  ["172.64.0.0", 13],
  ["173.245.48.0", 20],
  ["188.114.96.0", 20],
  ["190.93.240.0", 20],
  ["197.234.240.0", 22],
  ["198.41.128.0", 17],
];

function cloudflareNetworks(): BlockList {
  const ranges = new BlockList();
  for (const [network, prefix] of CLOUDFLARE_IPV4_RANGES) ranges.addSubnet(network, prefix, "ipv4");
  return ranges;
}

const CLOUDFLARE = cloudflareNetworks();

/** Null: this server could not answer, or the address lives in another zone and it cannot know it. */
type Records = readonly string[] | null;

interface Testimony {
  readonly ipv4: Records;
  readonly ipv6: Records;
}

async function readRecords(
  observer: DnsObserver,
  hostname: string,
  type: "resolve4" | "resolve6",
  errors: unknown[],
): Promise<Records> {
  try {
    return await observer[type](hostname);
  } catch (error) {
    if (isMissingRecord(error)) return [];
    errors.push(error);
    return null;
  }
}

/** A server of the zone sees the alias (CNAME) but not the address behind it in someone else's zone. */
async function pointsElsewhere(observer: DnsObserver, hostname: string): Promise<boolean> {
  try {
    return (await observer.resolveCname(hostname)).length > 0;
  } catch {
    // No alias here, or no answer about it: the empty address list stands as it is.
    return false;
  }
}

async function ask(observer: DnsObserver, hostname: string, errors: unknown[]): Promise<Testimony> {
  const [ipv4, ipv6] = await Promise.all([
    readRecords(observer, hostname, "resolve4", errors),
    readRecords(observer, hostname, "resolve6", errors),
  ]);
  return { ipv4, ipv6 };
}

async function askZoneServer(observer: DnsObserver, hostname: string, errors: unknown[]): Promise<Testimony> {
  const testimony = await ask(observer, hostname, errors);
  const knowsOnlyAlias = testimony.ipv4?.length === 0 && await pointsElsewhere(observer, hostname);
  return knowsOnlyAlias ? { ipv4: null, ipv6: null } : testimony;
}

function answered(testimonies: readonly Testimony[]): Testimony[] {
  return testimonies.filter(({ ipv4 }) => ipv4 !== null);
}

function canonicalIpv6(address: string): string {
  return isIP(address) === 6 ? new URL(`http://[${address}]`).hostname : address;
}

function unique(lists: readonly Records[]): string[] {
  return [...new Set(lists.flatMap((list) => list ?? []))];
}

interface Survey {
  /** What is typed into the domain's settings, from its own servers when they can be asked. */
  readonly entered: readonly Testimony[];
  readonly errors: readonly unknown[];
  /** What everybody else sees at the moment. */
  readonly spread: readonly Testimony[];
  readonly zone: DomainZone | null;
}

async function survey(hostname: string, resolver: DomainResolver): Promise<Survey> {
  const errors: unknown[] = [];
  const [zone, outside] = await Promise.all([
    resolver.findZone(hostname),
    Promise.all(resolver.publicObservers.map((observer) => ask(observer, hostname, errors))),
  ]);
  const own = answered(await Promise.all(
    (zone?.servers ?? []).map((server) => askZoneServer(server, hostname, errors)),
  ));
  const heardOutside = answered(outside);
  const spread = heardOutside.length > 0
    ? heardOutside
    : answered([await ask(resolver.local, hostname, errors)]);
  return { entered: own.length > 0 ? own : spread, errors, spread, zone };
}

function problem(code: string, message: string, hint: string, cause?: unknown): DomainProblem {
  return { cause, code, hint, message, ok: false, retryable: true };
}

function explainSilence(domain: string, errors: readonly unknown[]): DomainProblem {
  const codes = errors.flatMap((error) => connectionErrorCodes(error));
  const cause = new AggregateError(errors, `no DNS server answered: ${codes.join(", ")}`);
  // SERVFAIL is what a working public server says when the domain's own servers let it down.
  return codes.includes("ESERVFAIL")
    ? problem(
        "OSINARA_INSTALL_CUSTOM_DNS_BROKEN",
        `DNS-серверы, которые отвечают за ${domain}, не работают`,
        "Зайдите туда, где куплен домен, и проверьте, оплачен ли он и какие DNS-серверы у него указаны. Если недавно включали защиту DNSSEC, выключите её",
        cause,
      )
    : problem(
        "OSINARA_INSTALL_CUSTOM_DNS_LOOKUP_FAILED",
        `Не удалось узнать, куда ведёт ${domain}: ни один DNS-сервер не ответил`,
        "Проверьте выход сервера в интернет и попробуйте ещё раз",
        cause,
      );
}

function explainWrongAddress(input: {
  readonly addresses: readonly string[];
  /** The name this one is an alias of; DNS panels refuse an address next to an alias. */
  readonly alias: string | undefined;
  readonly domain: string;
  /** Added to the hint, so that both records are corrected in one visit to the settings. */
  readonly ipv6Advice: string | null;
  readonly publicIpv4: string;
  readonly record: string;
}): DomainProblem {
  const { addresses, alias, domain, ipv6Advice, publicIpv4, record } = input;
  const complete = (hint: string): string => ipv6Advice === null ? hint : `${hint}. Там же ${ipv6Advice}`;
  if (addresses.length === 0) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_MISSING",
      `У ${domain} пока нет записи, которая ведёт на сервер`,
      complete(`В настройках DNS домена добавьте запись: ${record}. Если уже добавили, подождите несколько минут и проверьте ещё раз`),
    );
  }
  if (addresses.some((address) => CLOUDFLARE.check(address, "ipv4"))) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_CLOUDFLARE",
      `${domain} работает через Cloudflare: запросы приходят к нему, а не на ваш сервер`,
      `В Cloudflare откройте DNS, найдите эту запись и нажмите на оранжевое облако, чтобы стало «DNS only». Значение записи должно быть ${publicIpv4}`,
    );
  }
  if (alias !== undefined) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH",
      `${domain} ведёт на другой сервер: это имя настроено как псевдоним ${alias}`,
      complete(`В настройках DNS домена удалите для этого имени запись типа CNAME и добавьте вместо неё: ${record}. После этого подождите несколько минут и проверьте ещё раз`),
    );
  }
  if (addresses.includes(publicIpv4)) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH",
      `${domain} ведёт сразу на несколько серверов: ${addresses.join(", ")}`,
      complete(`В настройках DNS домена оставьте одну запись: ${record}. Остальные записи типа A для этого имени удалите`),
    );
  }
  return problem(
    "OSINARA_INSTALL_CUSTOM_DNS_MISMATCH",
    `${domain} ведёт на другой сервер: ${addresses.join(", ")}`,
    complete(`В настройках DNS домена исправьте запись: ${record}. После этого подождите несколько минут и проверьте ещё раз`),
  );
}

/** What to type into the "name" field of a DNS panel: the part before the domain, `@` for itself. */
function recordName(hostname: string, zone: DomainZone | null): string {
  if (zone === null) return readableDomain(hostname);
  return hostname === zone.name ? "@" : readableDomain(hostname.slice(0, -(zone.name.length + 1)));
}

export async function checkCustomDomain(
  { input, ownIpv6 = [], publicIpv4, resolver }: DomainCheckInput,
): Promise<DomainCheck> {
  const normalized = normalizeDomainInput(input);
  if (!normalized.ok) return normalized;
  const { hostname } = normalized;
  const domain = readableDomain(hostname);
  const { entered, errors, spread, zone } = await survey(hostname, resolver);
  if (entered.length === 0) return explainSilence(domain, errors);

  const own = ownIpv6.map(canonicalIpv6);
  const foreignIpv6 = (testimonies: readonly Testimony[]): string[] =>
    unique(testimonies.map(({ ipv6 }) => ipv6)).filter((address) => !own.includes(canonicalIpv6(address)));
  const leadsHere = ({ ipv4 }: Testimony): boolean =>
    ipv4 !== null && ipv4.length > 0 && ipv4.every((address) => address === publicIpv4);

  const strayIpv6 = foreignIpv6(entered);
  const ipv6Advice = strayIpv6.length === 0
    ? null
    : `удалите записи типа AAAA (${strayIpv6.join(", ")}): через них сертификат запросят у другого сервера`;
  if (!entered.some(leadsHere)) {
    const aliases = await askInTurn(
      [...(zone?.servers ?? []), ...resolver.publicObservers, resolver.local],
      (observer) => observer.resolveCname(hostname),
    );
    return explainWrongAddress({
      addresses: unique(entered.map(({ ipv4 }) => ipv4)),
      alias: aliases?.[0],
      domain,
      ipv6Advice,
      publicIpv4,
      record: `тип A, имя «${recordName(hostname, zone)}», значение ${publicIpv4}`,
    });
  }
  if (ipv6Advice !== null) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_IPV6",
      `${domain} по IPv6 ведёт на другой сервер: ${strayIpv6.join(", ")}`,
      `В настройках DNS домена ${ipv6Advice}`,
    );
  }
  if (!entered.every(leadsHere) || !spread.every(leadsHere) || foreignIpv6(spread).length > 0) {
    return problem(
      "OSINARA_INSTALL_CUSTOM_DNS_PENDING",
      `Запись для ${domain} верная, но ещё не обновилась по всему интернету`,
      "Обычно это занимает от нескольких минут до часа, изредка до суток. Подождите и проверьте ещё раз",
    );
  }
  return { hostname, ok: true };
}
