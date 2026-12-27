/**
 * The server's public IPv4 address and the free name made of it.
 *
 * Exports:
 * - `requirePublicIpv4`: rejects private, reserved and malformed addresses.
 * - `discoverPublicIpv4`: asks independent observers and requires unanimous evidence from two of them.
 * - `normalizeSslipHostname`: the canonical sslip.io name of an address.
 *
 * Key constructs:
 * - A source that is blocked or answers with something else is an absent witness, and the reason is
 *   kept in the cause. Witnesses that contradict each other stop the installation: a majority vote
 *   could publish somebody else's server.
 */
import { BlockList, isIP } from "node:net";
import { networkInterfaces } from "node:os";

import type { PublicIpv4Source } from "../contracts.js";
import { InstallerError } from "../errors.js";
import { classifyConnection } from "./connection-error.js";

const MINIMUM_INDEPENDENT_OBSERVATIONS = 2;
/** https://www.iana.org/assignments/iana-ipv4-special-registry: nothing here is reachable from outside. */
const NON_PUBLIC_IPV4_RANGES: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];
/** 2000::/3 is the whole range of public IPv6 addresses. */
const PUBLIC_IPV6_PATTERN = /^[23][0-9a-f]{3}:/iu;

function nonPublicIpv4(): BlockList {
  const ranges = new BlockList();
  for (const [network, prefix] of NON_PUBLIC_IPV4_RANGES) ranges.addSubnet(network, prefix, "ipv4");
  return ranges;
}

const NON_PUBLIC_IPV4 = nonPublicIpv4();

export function requirePublicIpv4(value: string): string {
  const address = value.trim();
  if (isIP(address) !== 4 || NON_PUBLIC_IPV4.check(address, "ipv4")) {
    throw new InstallerError(
      "OSINARA_INSTALL_PUBLIC_IP_INVALID",
      `Адрес сервера ${address || "(пустой)"} не виден из интернета, Telegram не сможет к нему обратиться`,
      { hint: "Нужен сервер с собственным публичным адресом IPv4. Обычно он есть у любого виртуального сервера; если нет, закажите его у хостера" },
    );
  }
  return address;
}

function hasPublicIpv6(interfaces: ReturnType<typeof networkInterfaces>): boolean {
  return Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .some(({ address, family }) => family === "IPv6" && PUBLIC_IPV6_PATTERN.test(address));
}

interface Testimony {
  readonly address: string | null;
  readonly failure: Error | null;
  /** The source could only be reached over IPv6, or not at all because the server has no IPv4 route. */
  readonly lacksIpv4: boolean;
}

async function hear({ id, observe }: PublicIpv4Source): Promise<Testimony> {
  let answer: string;
  try {
    answer = (await observe()).trim();
  } catch (error) {
    return {
      address: null,
      failure: new Error(`${id}: ${error instanceof Error ? error.message : String(error)}`, { cause: error }),
      lacksIpv4: classifyConnection(error) === "no-route",
    };
  }
  const version = isIP(answer);
  if (version === 4) return { address: answer, failure: null, lacksIpv4: false };
  // A provider's stub page is as good as no answer; its text goes to the log in a bounded form.
  return {
    address: null,
    failure: new Error(`${id}: the answer is not an IPv4 address: ${JSON.stringify(answer.slice(0, 80))}`),
    lacksIpv4: version === 6,
  };
}

export async function discoverPublicIpv4(
  sources: readonly PublicIpv4Source[],
  readInterfaces: typeof networkInterfaces = networkInterfaces,
): Promise<string> {
  if (sources.length < MINIMUM_INDEPENDENT_OBSERVATIONS || new Set(sources.map(({ id }) => id)).size !== sources.length) {
    throw new Error("at least two public IPv4 sources with distinct identifiers are required");
  }

  const testimonies = await Promise.all(sources.map(hear));
  const observed = testimonies.flatMap(({ address }) => address ?? []);
  if (observed.length < MINIMUM_INDEPENDENT_OBSERVATIONS) {
    const failures = testimonies.flatMap(({ failure }) => failure ?? []);
    const cause = new AggregateError(failures, failures.map(({ message }) => message).join("; "));
    if (testimonies.every(({ lacksIpv4 }) => lacksIpv4) && hasPublicIpv6(readInterfaces())) {
      throw new InstallerError(
        "OSINARA_INSTALL_PUBLIC_IPV4_MISSING",
        "У сервера есть только адрес IPv6, а Telegram обращается к ботам только по IPv4",
        { cause, hint: "Подключите серверу адрес IPv4 в панели хостера (часто это отдельная недорогая услуга) и повторите установку" },
      );
    }
    throw new InstallerError(
      "OSINARA_INSTALL_PUBLIC_IP_EVIDENCE_INSUFFICIENT",
      `Не удалось узнать внешний адрес сервера: из ${sources.length} сайтов, которые его показывают, ответили ${observed.length}, а нужно хотя бы ${MINIMUM_INDEPENDENT_OBSERVATIONS}`,
      { cause, hint: "Проверьте, открыт ли у сервера выход в интернет на порт 443, и повторите установку через пару минут" },
    );
  }

  const [address, ...others] = [...new Set(observed.map(requirePublicIpv4))] as [string, ...string[]];
  if (others.length > 0) {
    throw new InstallerError(
      "OSINARA_INSTALL_PUBLIC_IP_DISAGREEMENT",
      `Сервер выходит в интернет под разными адресами: ${[address, ...others].join(", ")}. Непонятно, по какому из них он доступен`,
      { hint: "Отключите на сервере VPN или прокси, через которые идут исходящие соединения, и повторите установку" },
    );
  }
  return address;
}

export function normalizeSslipHostname(publicIpv4: string): string {
  return `${requirePublicIpv4(publicIpv4).replaceAll(".", "-")}.sslip.io`;
}
