/**
 * Whether the server reaches the services Osinara is installed from and works with.
 *
 * Exports:
 * - `probeNetwork`: asks all of them at once and explains in words what will not work.
 * - `NetworkProbeReport`: findings for the person plus the raw outcome of each host for the log.
 *
 * Any HTTP answer proves the way is open, whatever its status. One dead host is that host's trouble;
 * all of them dead is the server's own, so then there is a single finding about the cause.
 */
import type { FindingSeverity, HostFinding } from "./host-checks.js";

type ProbeOutcome = "clock" | "dns" | "reachable" | "unreachable";

export interface HostProbe {
  /** Error codes for the log; null when the host answered. */
  readonly detail: string | null;
  readonly host: string;
  readonly outcome: ProbeOutcome;
}

export interface NetworkProbeReport {
  readonly findings: readonly HostFinding[];
  readonly probes: readonly HostProbe[];
}

export interface NetworkProbeDeps {
  readonly fetch: typeof fetch;
  readonly now: () => Date;
  readonly timeoutMs: number;
}

interface ProbeTarget {
  readonly code: string;
  readonly hint: string;
  readonly host: string;
  readonly path: string;
  readonly purpose: string;
  readonly severity: FindingSeverity;
}

const OUTGOING_HINT = "Проверьте, не закрыт ли у сервера выход в интернет: настройки сети у хостера и файрвол. Если адрес блокируется в стране сервера, возьмите сервер в другой стране";

const TARGETS: readonly ProbeTarget[] = [
  {
    code: "OSINARA_NETWORK_GITHUB_UNREACHABLE",
    hint: OUTGOING_HINT,
    host: "github.com",
    path: "/",
    purpose: "оттуда скачиваются сама Osinara и её обновления",
    severity: "block",
  },
  {
    code: "OSINARA_NETWORK_GHCR_UNREACHABLE",
    hint: OUTGOING_HINT,
    host: "ghcr.io",
    path: "/v2/",
    purpose: "там хранятся готовые программы, из которых состоит Osinara",
    severity: "block",
  },
  {
    // Not a certain failure: a Docker already on the server may take these images from a mirror.
    code: "OSINARA_NETWORK_DOCKER_HUB_UNREACHABLE",
    hint: `Продолжать стоит, только если Docker на этом сервере настроен на зеркало. ${OUTGOING_HINT}`,
    host: "registry-1.docker.io",
    path: "/v2/",
    purpose: "оттуда скачиваются база данных и веб-сервер",
    severity: "confirm",
  },
  {
    code: "OSINARA_NETWORK_HUGGINGFACE_UNREACHABLE",
    hint: `Без модели поиска установка остановится на запуске. ${OUTGOING_HINT}`,
    host: "huggingface.co",
    path: "/",
    purpose: "оттуда скачивается модель, которая ищет по памяти бота",
    severity: "confirm",
  },
  {
    code: "OSINARA_NETWORK_TELEGRAM_UNREACHABLE",
    hint: "Так бывает на серверах в России: Telegram там доступен с перебоями. Возьмите сервер в другой стране, например в Германии, Нидерландах или Финляндии",
    host: "api.telegram.org",
    path: "/",
    purpose: "через этот адрес бот получает и отправляет сообщения, без него он не заработает",
    severity: "block",
  },
  {
    code: "OSINARA_NETWORK_LETSENCRYPT_UNREACHABLE",
    hint: `Продолжать стоит, если HTTPS на этом сервере уже настроен другой программой. ${OUTGOING_HINT}`,
    host: "acme-v02.api.letsencrypt.org",
    path: "/directory",
    purpose: "там выпускается сертификат для защищённого соединения с Telegram",
    severity: "confirm",
  },
];

const DNS_CODES: readonly string[] = ["EAI_AGAIN", "EAI_FAIL", "ENOTFOUND"];
const CLOCK_CODES: readonly string[] = ["CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID"];

/** fetch hides the reason in causes, and behind several addresses of one host in an aggregate. */
function errorCodes(error: unknown, visited: Set<unknown> = new Set()): string[] {
  if (!(error instanceof Error) || visited.has(error)) return [];
  visited.add(error);
  const own = "code" in error && typeof error.code === "string" ? error.code : error.name;
  const nested = error instanceof AggregateError ? (error.errors as unknown[]) : [];
  return [own, ...[error.cause, ...nested].flatMap((inner) => errorCodes(inner, visited))];
}

function classify(codes: readonly string[]): ProbeOutcome {
  if (codes.some((code) => CLOCK_CODES.includes(code))) return "clock";
  return codes.some((code) => DNS_CODES.includes(code)) ? "dns" : "unreachable";
}

async function askOnce({ host, path }: ProbeTarget, deps: NetworkProbeDeps): Promise<HostProbe> {
  try {
    await deps.fetch(`https://${host}${path}`, {
      method: "HEAD",
      redirect: "manual",
      signal: AbortSignal.timeout(deps.timeoutMs),
    });
    return { detail: null, host, outcome: "reachable" };
  } catch (error) {
    const codes = errorCodes(error);
    return { detail: codes.join(" < "), host, outcome: classify(codes) };
  }
}

async function ask(target: ProbeTarget, deps: NetworkProbeDeps): Promise<HostProbe> {
  const first = await askOnce(target, deps);
  // One lost packet must not turn a good server away.
  return first.outcome === "reachable" ? first : await askOnce(target, deps);
}

function serverTime(now: Date): string {
  const [date, time] = now.toISOString().split("T") as [string, string];
  return `${date.split("-").reverse().join(".")} ${time.slice(0, 5)} по UTC`;
}

function clockFinding(hosts: readonly string[], now: Date): HostFinding {
  return {
    code: "OSINARA_HOST_CLOCK_WRONG",
    hint: "Сверьте время. Включите автоматическую настройку командой timedatectl set-ntp true, подождите минуту и повторите установку",
    message: `Похоже, на сервере неверное время: ${serverTime(now)}. Из-за этого не открываются защищённые соединения с ${hosts.join(", ")}`,
    severity: "block",
  };
}

function offlineFinding(probes: readonly HostProbe[]): HostFinding {
  if (probes.every((probe) => probe.outcome === "dns")) {
    return {
      code: "OSINARA_NETWORK_DNS_FAILED",
      hint: "Проверьте настройки DNS: обычно помогает указать у хостера или в /etc/resolv.conf сервер 1.1.1.1 или 8.8.8.8. Затем повторите установку",
      message: "Сервер не может найти в интернете ни одного адреса: на нём не работает DNS или нет интернета",
      severity: "block",
    };
  }
  return {
    code: "OSINARA_NETWORK_OFFLINE",
    hint: "Проверьте настройки сети у хостера и файрвол: исходящие соединения на порт 443 должны быть открыты. Затем повторите установку",
    message: "С сервера не открывается ни один нужный адрес: нет выхода в интернет",
    severity: "block",
  };
}

function explain(probes: readonly HostProbe[], now: Date): HostFinding[] {
  const clock = probes.filter((probe) => probe.outcome === "clock").map((probe) => probe.host);
  const clockFindings = clock.length === 0 ? [] : [clockFinding(clock, now)];
  const closed = probes.filter((probe) => probe.outcome === "dns" || probe.outcome === "unreachable");
  if (closed.length === probes.length) return [offlineFinding(closed)];
  return [
    ...clockFindings,
    ...TARGETS.filter((target) => closed.some((probe) => probe.host === target.host)).map(
      ({ code, hint, host, purpose, severity }) => ({
        code,
        hint,
        message: `Сервер не может открыть ${host}: ${purpose}`,
        severity,
      }),
    ),
  ];
}

export async function probeNetwork(deps: NetworkProbeDeps): Promise<NetworkProbeReport> {
  const probes = await Promise.all(TARGETS.map((target) => ask(target, deps)));
  return { findings: explain(probes, deps.now()), probes };
}
