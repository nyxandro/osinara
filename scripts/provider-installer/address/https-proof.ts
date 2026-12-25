/**
 * Proof that the address works over HTTPS with a certificate Telegram will accept.
 *
 * Exports:
 * - `requestPublicHealth`: one request that tells the certificate apart from the answer behind it.
 * - `waitForTrustedHttps`: waits for the proof and stops early when Traefik has already logged a refusal.
 * - `explainHttpsFailure`: a failed request in words, also for the checks of an installed server.
 *
 * Key constructs:
 * - A trusted Let's Encrypt certificate proves more than the page behind it: to issue one they came in
 *   from the internet to port 443 of this very server. So any HTTP status proves the address before
 *   Osinara itself has started.
 * - Our own proxy is asked on the server itself. Many providers do not let a server reach its own public
 *   address, and a foreign server behind a wrong record could not pass for ours. Someone else's proxy is
 *   asked by the public address, because how it answers inside proves nothing.
 */
import { request } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, type TLSSocket } from "node:tls";

import { HostCommandError } from "../process-runner.js";
import { parseAcmeFailure, type AcmeFailure } from "./acme-failure.js";
import { classifyConnection, connectionErrorCodes, type ConnectionTrouble } from "./connection-error.js";
import type { Explanation } from "./explanation.js";

export const HEALTH_PATH = "/v1/health";
/** Where Traefik of this server listens, seen from the server itself. */
export const OWN_PROXY_ADDRESS = "127.0.0.1";
const REQUEST_TIMEOUT_MS = 10_000;
const POLL_INTERVAL_MS = 3_000;
const HTTPS_PORT = 443;
const ERROR_SEPARATOR = " < ";

export interface PublicHealthRequest {
  /** Our own certificate (PEM), trusted instead of the public authorities. */
  readonly ca?: string | undefined;
  /** Connects to this address instead of the one the name resolves to; the name is still verified. */
  readonly connectTo?: string | undefined;
  readonly timeoutMs?: number;
  readonly url: string;
}

export interface PublicHealth {
  /** Technical codes of what went wrong, for the log and for `explainHttpsFailure`. */
  readonly error?: string;
  readonly status?: number;
  /** `none`: no encrypted connection came up at all. */
  readonly tls: "none" | "trusted" | "untrusted";
}

export type RequestPublicHealth = (input: PublicHealthRequest) => Promise<PublicHealth>;

/** Never rejects for a failed connection: that is an answer here. Redirects are not followed. */
export const requestPublicHealth: RequestPublicHealth = async ({
  ca,
  connectTo,
  timeoutMs = REQUEST_TIMEOUT_MS,
  url,
}) => {
  const target = new URL(url);
  return await new Promise<PublicHealth>((resolve) => {
    let certificate: PublicHealth = { tls: "none" };
    const outgoing = request({
      // A pooled connection would hide a certificate that has been replaced since.
      agent: false,
      ca,
      checkServerIdentity: (_name, peer) => checkServerIdentity(target.hostname, peer),
      headers: { host: target.host },
      host: connectTo ?? target.hostname,
      path: `${target.pathname}${target.search}`,
      port: target.port === "" ? HTTPS_PORT : Number(target.port),
      // An untrusted certificate is a finding to report; nothing secret travels in this request.
      rejectUnauthorized: false,
      // RFC 6066 forbids an IP address in this field, and Telegram leaves it out for one too.
      servername: isIP(target.hostname) === 0 ? target.hostname : "",
    });
    const timer = setTimeout(() => {
      outgoing.destroy(Object.assign(new Error(`no answer in ${timeoutMs} ms`), { code: "ETIMEDOUT" }));
    }, timeoutMs);
    const settle = (health: PublicHealth): void => {
      clearTimeout(timer);
      resolve(health);
    };
    outgoing.on("socket", (socket) => {
      const secure = socket as TLSSocket;
      secure.once("secureConnect", () => {
        certificate = secure.authorized
          ? { tls: "trusted" }
          : { error: String(secure.authorizationError), tls: "untrusted" };
      });
    });
    outgoing.on("response", (response) => {
      settle({ ...certificate, ...(response.statusCode === undefined ? {} : { status: response.statusCode }) });
      response.destroy();
    });
    outgoing.on("error", (error) => {
      settle({ ...certificate, error: certificate.error ?? connectionErrorCodes(error).join(ERROR_SEPARATOR) });
    });
    outgoing.end();
  });
};

export function isHealthy({ status, tls }: PublicHealth): boolean {
  return tls === "trusted" && status === 200;
}

/** Why no encrypted connection came up; meaningful for `tls: "none"`. */
export function connectionTrouble({ error }: PublicHealth): ConnectionTrouble {
  return error?.split(ERROR_SEPARATOR).map(classifyConnection).find((trouble) => trouble !== "other") ?? "other";
}

export interface HttpsFailure extends Explanation {
  /** Present when Let's Encrypt named the reason; `rate-limited` is the one another address cures. */
  readonly acme?: AcmeFailure;
  readonly kind: "certificate-refused" | "no-answer" | "unhealthy" | "untrusted";
  readonly last: PublicHealth;
}

const PROXY_TROUBLES: Readonly<Partial<Record<ConnectionTrouble, string>>> = {
  dns: "это имя не находится в DNS",
  "no-route": "до этого адреса нет пути по сети",
  refused: "на порту 443 никто не отвечает",
  reset: "соединение обрывается",
  timeout: "ответа нет, похоже, порт 443 закрыт файрволом",
};

const CERTIFICATE_TROUBLES: Readonly<Record<string, string>> = {
  CERT_HAS_EXPIRED: "сертификат просрочен",
  CERT_NOT_YET_VALID: "сертификат ещё не начал действовать, проверьте время на сервере",
  DEPTH_ZERO_SELF_SIGNED_CERT: "сертификат самодельный",
  ERR_TLS_CERT_ALTNAME_INVALID: "сертификат выдан на другое имя",
  SELF_SIGNED_CERT_IN_CHAIN: "сертификат самодельный",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "прокси отдаёт сертификат не целиком, без промежуточных",
};

/** `ownsProxy`: HTTPS is served by Osinara's Traefik and not by a proxy the person set up. */
export function explainHttpsFailure(hostname: string, last: PublicHealth, ownsProxy: boolean): HttpsFailure {
  const address = `https://${hostname}`;
  const cause = new Error(`GET ${address}: tls=${last.tls} status=${last.status ?? "none"} ${last.error ?? ""}`.trim());
  if (last.tls === "none") {
    const trouble = connectionTrouble(last);
    return {
      cause,
      code: "OSINARA_INSTALL_HTTPS_NO_ANSWER",
      hint: trouble === "dns"
        ? "Проверьте запись типа A в настройках DNS домена и то, что домен оплачен"
        : ownsProxy
          ? "Проверьте, не заняла ли порт 443 другая программа: ss -ltnp | grep ':443'"
          : "Проверьте, что ваш прокси запущен и обслуживает это имя, а порт 443 открыт в файрволе хостера",
      kind: "no-answer",
      last,
      message: `${address} не открывается: ${PROXY_TROUBLES[trouble] ?? "защищённое соединение не устанавливается"}`,
    };
  }
  if (last.tls === "untrusted") {
    return {
      cause,
      code: "OSINARA_INSTALL_HTTPS_UNTRUSTED",
      hint: ownsProxy
        ? "Проверьте, что порт 443 открыт для входящих соединений в панели хостера, и попробуйте снова"
        : "Настройте на прокси сертификат Let's Encrypt для этого имени: certbot для nginx, Caddy получает его сам",
      kind: "untrusted",
      last,
      message: ownsProxy
        ? `Для ${address} пока нет действующего сертификата, Telegram такой адрес не примет`
        : `${address} открывается, но Telegram его не примет: ${CERTIFICATE_TROUBLES[last.error ?? ""] ?? "сертификату нельзя доверять"}`,
    };
  }
  return {
    cause,
    code: "OSINARA_INSTALL_HTTPS_UNHEALTHY",
    hint: ownsProxy
      ? "Причину покажет журнал: osinara logs"
      : "Проверьте, что прокси пересылает это имя на 127.0.0.1:8082, а прокси в Docker — на http://edge:80 в сети osinara-production-edge-frontend. Если пересылает, причину покажет журнал: osinara logs",
    kind: "unhealthy",
    last,
    message: `${address} открывается, но Osinara за ним не отвечает (${
      last.status === undefined ? "соединение обрывается" : `код ответа ${last.status}`
    })`,
  };
}

/**
 * The access log shares this stream, so strangers with long addresses can make it too large to read. The
 * log only explains a refusal; the certificate itself is asked for again either way.
 */
async function recentProxyLogs(read: () => Promise<string>): Promise<string> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof HostCommandError) return "";
    throw error;
  }
}

export interface TrustedHttpsWait {
  /** The last start of Traefik: refusals logged before it belong to an earlier attempt. */
  readonly attemptStartedAt: Date;
  /** Our own certificate (PEM) when the address is a bare IP. */
  readonly ca?: string | undefined;
  readonly clock: () => Date;
  /** `healthy` also requires Osinara itself to answer. */
  readonly expect: "any-response" | "healthy";
  readonly hostname: string;
  /** Called after every attempt that did not succeed. */
  readonly onWait: (state: { readonly elapsedMs: number; readonly last: PublicHealth }) => void;
  /** Null when the proxy is not ours: then there is no log, and the public address is asked. */
  readonly readProxyLogs: (() => Promise<string>) | null;
  readonly requestHealth?: RequestPublicHealth;
  readonly sleep: (milliseconds: number) => Promise<void>;
  readonly timeoutMs: number;
}

export type TrustedHttpsResult = { readonly failure: HttpsFailure; readonly ok: false } | { readonly ok: true };

export async function waitForTrustedHttps(wait: TrustedHttpsWait): Promise<TrustedHttpsResult> {
  const { attemptStartedAt, ca, clock, expect, hostname, onWait, readProxyLogs, sleep, timeoutMs } = wait;
  const requestHealth = wait.requestHealth ?? requestPublicHealth;
  const startedAt = clock().getTime();
  const connectTo = readProxyLogs === null ? undefined : OWN_PROXY_ADDRESS;

  for (;;) {
    const last = await requestHealth({ ca, connectTo, url: `https://${hostname}${HEALTH_PATH}` });
    const proven = expect === "healthy" ? isHealthy(last) : last.tls === "trusted" && last.status !== undefined;
    if (proven) return { ok: true };

    if (readProxyLogs !== null && last.tls !== "trusted") {
      const acme = parseAcmeFailure(await recentProxyLogs(readProxyLogs), { hostname, since: attemptStartedAt });
      if (acme !== null) {
        const { cause, code, hint, message } = acme;
        return { failure: { acme, cause, code, hint, kind: "certificate-refused", last, message }, ok: false };
      }
    }
    const elapsedMs = clock().getTime() - startedAt;
    onWait({ elapsedMs, last });
    if (elapsedMs >= timeoutMs) {
      return { failure: explainHttpsFailure(hostname, last, readProxyLogs !== null), ok: false };
    }
    await sleep(POLL_INTERVAL_MS);
  }
}
