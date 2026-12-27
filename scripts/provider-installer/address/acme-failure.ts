/**
 * Why Let's Encrypt refused a certificate, from the log of Traefik.
 *
 * Exports:
 * - `AcmeFailure`: the refusal in words, with the moment a rate limit ends.
 * - `parseAcmeFailure`: the newest refusal in a piece of the log, or null.
 *
 * Traefik asks once and only writes the answer down, so this line is the single place with the real
 * reason. Log format: JSON lines, `message` names the failed operation, `error` carries the answer as
 * `urn:ietf:params:acme:error:TYPE :: DETAIL` (Traefik v3.7.12, lego v5.3.1, Let's Encrypt Boulder).
 */
import { type Explanation, formatUtcMoment } from "./explanation.js";

export type AcmeFailureKind = "caa" | "dns" | "other-server" | "port-closed" | "rate-limited" | "unknown";
/**
 * `shared-name`: the limit of everyone under one parent domain, which is what ends for sslip.io;
 * `same-name`: this very address was issued too often; `failed-attempts`: too many refusals in an hour.
 */
export type AcmeRateLimit = "failed-attempts" | "other" | "same-name" | "shared-name";

export interface AcmeFailure extends Explanation {
  /** Null when the line has no readable time. */
  readonly at: Date | null;
  /** The refusal as it was logged, for the log. */
  readonly detail: string;
  readonly kind: AcmeFailureKind;
  readonly limit?: AcmeRateLimit;
  readonly retryAfter?: Date;
}

export interface AcmeFailureFilter {
  /** Other projects may share this Traefik; their refusals do not concern this address. */
  readonly hostname: string;
  /** Start of the current attempt: older lines describe a trouble that may be fixed already. */
  readonly since: Date;
}

type Verdict = Explanation & Pick<AcmeFailure, "kind" | "limit" | "retryAfter">;

const FAILED_OPERATION = /^(?:Unable to obtain|Error renewing) ACME certificate/u;
const PROBLEM = /urn:ietf:params:acme:error:([A-Za-z]+)(?:\s*::\s*([\s\S]*))?/u;
const RETRY_AFTER = /retry after (\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})/u;
const PORT_HINT = "Откройте порт 443 для входящих соединений (TCP) в панели хостера: раздел «Файрвол», «Сетевые правила» или Security Group. Если сервер стоит дома, пробросьте порт 443 ещё и на роутере";

interface LogEntry {
  readonly at: Date | null;
  readonly error: string;
  readonly names: readonly string[];
}

function readEntry(line: string): LogEntry | null {
  // `docker compose logs` may put the container name in front of the program's own line.
  const start = line.indexOf("{");
  if (start === -1) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(line.slice(start));
  } catch {
    return null;
  }
  if (typeof decoded !== "object" || decoded === null) return null;
  const { domains, error, message, time } = decoded as Record<string, unknown>;
  // The access log shares this stream and repeats what strangers request, so only these fields count.
  if (typeof message !== "string" || !FAILED_OPERATION.test(message) || typeof error !== "string") return null;
  const at = typeof time === "string" ? new Date(time) : null;
  return {
    at: at === null || Number.isNaN(at.getTime()) ? null : at,
    error,
    // A failed renewal names its domain in the message: "…certificate: {bot.example.com []}".
    names: Array.isArray(domains) ? domains.map(String) : message.split(/[^\w.-]+/u),
  };
}

function explainConnection(detail: string): Verdict {
  const base = { code: "OSINARA_INSTALL_ACME_PORT_CLOSED", hint: PORT_HINT, kind: "port-closed" } as const;
  if (/secondary validation/iu.test(detail)) {
    return {
      ...base,
      hint: "Проверьте, не пропускает ли файрвол соединения только из некоторых стран: порт 443 должен быть открыт для всех адресов",
      message: "Let's Encrypt проверяет сервер из нескольких стран, и часть проверок до него не дошла",
    };
  }
  if (/refused/iu.test(detail)) {
    return { ...base, message: "Снаружи сервер отклоняет соединения на порт 443, поэтому Let's Encrypt не выдал сертификат" };
  }
  if (/reset|error getting validation data|slow or overloaded/iu.test(detail)) {
    return {
      ...base,
      hint: `Проверьте, не обрывает ли соединения защита от атак у хостера. ${PORT_HINT}`,
      message: "Let's Encrypt подключился к серверу, но соединение оборвалось, поэтому сертификат не выдан",
    };
  }
  return { ...base, message: "Порт 443 закрыт снаружи: Let's Encrypt не смог подключиться к серверу и не выдал сертификат" };
}

function explainRateLimit(detail: string): Verdict {
  const moment = RETRY_AFTER.exec(detail);
  const retryAfter = moment === null ? undefined : new Date(`${moment[1]}T${moment[2]}Z`);
  const until = retryAfter === undefined ? "" : ` до ${formatUtcMoment(retryAfter)}`;
  const base = {
    code: "OSINARA_INSTALL_ACME_RATE_LIMITED",
    kind: "rate-limited",
    ...(retryAfter === undefined ? {} : { retryAfter }),
  } as const;
  const wait = retryAfter === undefined ? "Подождите несколько часов" : `Подождите${until}`;
  if (/exact set/iu.test(detail)) {
    return {
      ...base,
      hint: `${wait} или возьмите другое имя, например bot2 вместо bot`,
      limit: "same-name",
      message: `Сертификат для этого имени за неделю уже получали слишком много раз, Let's Encrypt не выдаёт новый${until}`,
    };
  }
  const shared = /too many certificates[\s\S]*? issued for "([^"]+)"/iu.exec(detail);
  if (shared !== null) {
    return {
      ...base,
      hint: `${wait} или выберите другой адрес`,
      limit: "shared-name",
      message: `Общий на всех лимит сертификатов для имён внутри ${shared[1]} исчерпан, Let's Encrypt не выдаёт новые${until}`,
    };
  }
  if (/failed authorizations/iu.test(detail)) {
    return {
      ...base,
      hint: `Сначала устраните причину: чаще всего это закрытый порт 443 или домен, который ведёт на другой сервер. ${wait} и попробуйте снова`,
      limit: "failed-attempts",
      message: `Слишком много неудачных попыток подряд, Let's Encrypt сделал паузу${until}`,
    };
  }
  return {
    ...base,
    hint: `${wait} и попробуйте снова`,
    limit: "other",
    message: `Let's Encrypt временно ограничил выдачу сертификатов этому серверу${until}`,
  };
}

function explainDns(detail: string): Verdict {
  const base = { code: "OSINARA_INSTALL_ACME_DNS", kind: "dns" } as const;
  if (/DNSSEC/u.test(detail)) {
    return {
      ...base,
      hint: "Там, где куплен домен, выключите DNSSEC или исправьте его настройки. Через час попробуйте снова",
      message: "У домена сломана защита DNSSEC, поэтому Let's Encrypt не верит его адресу",
    };
  }
  if (/SERVFAIL|query timed out|REFUSED|nameservers may be malfunctioning/iu.test(detail)) {
    return {
      ...base,
      hint: "Проверьте там, где куплен домен, какие DNS-серверы у него указаны и оплачен ли он. Если всё верно, попробуйте снова через несколько минут",
      message: "DNS-серверы домена не ответили Let's Encrypt, поэтому сертификат не выдан",
    };
  }
  return {
    ...base,
    hint: "Проверьте в настройках DNS запись типа A для этого имени. Если добавили её недавно, подождите несколько минут и попробуйте снова",
    message: "Let's Encrypt не нашёл, на какой сервер ведёт это имя, поэтому сертификат не выдан",
  };
}

function explainUnknown(error: string): Verdict {
  // Without a refusal of Let's Encrypt itself the request never got there.
  const unreachable = !PROBLEM.test(error)
    && /dial tcp|timeout|deadline exceeded|no such host|connection re(?:fused|set)|TLS handshake|EOF/iu.test(error);
  return unreachable
    ? {
        code: "OSINARA_INSTALL_ACME_UNREACHABLE",
        hint: "Проверьте, открыт ли у сервера выход в интернет, и попробуйте снова через несколько минут",
        kind: "unknown",
        message: "Сервер не смог связаться с Let's Encrypt, чтобы получить сертификат",
      }
    : {
        code: "OSINARA_INSTALL_ACME_REFUSED",
        hint: "Попробуйте снова через несколько минут. Если не поможет, возьмите другое имя или выберите установку без домена",
        kind: "unknown",
        message: "Let's Encrypt не выдал сертификат по причине, которую программа не узнала. Его ответ записан в журнал установки",
      };
}

function explain(error: string): Verdict {
  const problem = PROBLEM.exec(error);
  const type = problem?.[1] ?? "";
  const detail = problem?.[2] ?? "";
  if (type === "connection") return explainConnection(detail);
  if (type === "rateLimited") return explainRateLimit(detail);
  if (type === "dns") return explainDns(detail);
  if (type === "caa") {
    return {
      code: "OSINARA_INSTALL_ACME_CAA",
      hint: "В настройках DNS найдите записи типа CAA и добавьте ещё одну со значением 0 issue \"letsencrypt.org\" или удалите их все",
      kind: "caa",
      message: "Настройки домена запрещают Let's Encrypt выдавать для него сертификаты (запись CAA)",
    };
  }
  if (type === "unauthorized" || type === "tls" || /Server only speaks HTTP/u.test(detail)) {
    return {
      code: "OSINARA_INSTALL_ACME_OTHER_SERVER",
      hint: "Проверьте, что запись типа A ведёт на этот сервер, записи типа AAAA нет, а в Cloudflare для имени выбрано «DNS only»",
      kind: "other-server",
      message: "По этому адресу на порту 443 отвечает другой сервер или программа, поэтому сертификат не выдан",
    };
  }
  return explainUnknown(error);
}

export function parseAcmeFailure(logText: string, filter?: AcmeFailureFilter): AcmeFailure | null {
  // Log times are whole seconds, so the second the attempt began in belongs to it.
  const since = filter === undefined ? 0 : Math.floor(filter.since.getTime() / 1_000) * 1_000;
  const newest = logText
    .split(/\r?\n/u)
    .flatMap((line) => readEntry(line) ?? [])
    .filter(({ at, names }) => (at === null || at.getTime() >= since)
      && (filter === undefined || names.includes(filter.hostname)))
    .at(-1);
  if (newest === undefined) return null;
  return { ...explain(newest.error), at: newest.at, cause: new Error(newest.error), detail: newest.error };
}
