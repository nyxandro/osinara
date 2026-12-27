/**
 * External TLS proxy probe executed before anything of Osinara runs.
 *
 * Exports:
 * - `probeExternalProxy`: proves that the operator's proxy publishes the hostname AND routes it to
 *   Osinara, not merely that something answers HTTPS for that name.
 * - `ExternalProxyProof`: how much the answer proves.
 * - `externalProxySnippets`: ready settings for nginx and Caddy.
 *
 * Key constructs:
 * - A one-shot listener on the loopback edge port answers the health path with a random token.
 * - A host-level proxy forwarding to the edge port returns that token end to end.
 * - A containerized proxy whose upstream `edge` does not exist yet returns a gateway error.
 * - Any other answer means the name is served by something else. Every failure is an `InstallerError`
 *   that says what to change, and the port is free again, so the probe can simply be repeated.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";

import { classifyConnection, type ConnectionTrouble } from "./address/connection-error.js";
import { InstallerError } from "./errors.js";

const PROBE_TIMEOUT_MS = 10_000;
const HEALTH_PATH = "/v1/health";
/** Gateway errors are the only acceptable non-token answers: the upstream is simply not up yet. */
const UPSTREAM_MISSING_STATUSES: ReadonlySet<number> = new Set([502, 503, 504]);

export interface ExternalProxyProbeInput {
  readonly fetch: typeof fetch;
  readonly hostname: string;
  /** Loopback port the edge will publish after installation; must be free when the probe runs. */
  readonly listenPort: number;
}

/**
 * `forwarding`: the proxy hands requests over to Osinara's port. `upstream-missing`: it serves the name
 * but found nobody behind it; right for a proxy in Docker, and final only once Osinara has started.
 */
export type ExternalProxyProof = "forwarding" | "upstream-missing";

export function externalProxySnippets(hostname: string, port: number): string {
  return [
    `Для nginx создайте файл /etc/nginx/conf.d/osinara.conf:`,
    `server {`,
    `  listen 80;`,
    `  server_name ${hostname};`,
    `  client_max_body_size 50m;`,
    `  location / {`,
    `    proxy_pass http://127.0.0.1:${port};`,
    `    proxy_set_header Host $host;`,
    `    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`,
    `    proxy_set_header X-Forwarded-Proto $scheme;`,
    `  }`,
    `}`,
    `и выполните: nginx -t && systemctl reload nginx && certbot --nginx -d ${hostname}`,
    `Для Caddy добавьте в /etc/caddy/Caddyfile:`,
    `${hostname} {`,
    `  reverse_proxy 127.0.0.1:${port}`,
    `}`,
    `и выполните: systemctl reload caddy`,
    `Если прокси сам работает в Docker, направьте имя на http://edge:80. Команду, которая соединит его с Osinara, установка подскажет дальше`,
  ].join("\n");
}

const UNREACHABLE_REASONS: Readonly<Partial<Record<ConnectionTrouble, string>>> = {
  certificate: "у прокси нет подходящего сертификата для этого имени",
  dns: "это имя не находится в DNS",
  handshake: "прокси не обслуживает это имя по HTTPS",
  refused: "на порту 443 никто не отвечает",
  timeout: "прокси не отвечает",
};

async function listenOnLoopback(port: number, token: string): Promise<Server> {
  const server = createServer((request, response) => {
    if (request.url === HEALTH_PATH) {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(token);
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ exclusive: true, host: "127.0.0.1", port }, () => resolve());
  }).catch((error: unknown) => {
    throw new InstallerError(
      "OSINARA_INSTALL_PORT_UNAVAILABLE",
      `Порт ${port} на сервере занят другой программой, а он нужен Osinara`,
      { cause: error, hint: `Посмотрите, кто его занял: ss -ltnp | grep ':${port}'. Остановите эту программу и проверьте снова` },
    );
  });
  return server;
}

export async function probeExternalProxy(input: ExternalProxyProbeInput): Promise<ExternalProxyProof> {
  const { hostname, listenPort } = input;
  const address = `https://${hostname}`;
  const snippets = externalProxySnippets(hostname, listenPort);
  const token = randomUUID();
  const server = await listenOnLoopback(listenPort, token);
  try {
    let response: Response;
    let body: string;
    try {
      response = await input.fetch(`${address}${HEALTH_PATH}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      body = await response.text();
    } catch (error) {
      throw new InstallerError(
        "OSINARA_INSTALL_EXTERNAL_PROXY_UNREACHABLE",
        `${address} не открывается: ${UNREACHABLE_REASONS[classifyConnection(error)] ?? "соединение обрывается"}`,
        { cause: error, hint: `Настройте прокси и проверьте снова.\n${snippets}` },
      );
    }
    if (UPSTREAM_MISSING_STATUSES.has(response.status)) return "upstream-missing";
    if (response.status === 200 && body === token) return "forwarding";
    throw new InstallerError(
      "OSINARA_INSTALL_EXTERNAL_PROXY_MISROUTED",
      `${address} открывается, но прокси не передаёт запросы в Osinara (код ответа ${response.status})`,
      {
        cause: new Error(`GET ${address}${HEALTH_PATH}: HTTP ${response.status}, body is not the probe token`),
        hint: `Направьте это имя на 127.0.0.1:${listenPort} и проверьте снова.\n${snippets}`,
      },
    );
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}
