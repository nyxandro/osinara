/**
 * Strict production host process and deployment-manifest contracts.
 *
 * Exports:
 * - `releaseEnvironmentFromManifest`: validates schema v1 and emits five fresh-install image refs.
 * - `releaseAppImageFromManifest`: the app image the updater controller is taken from.
 * - `parseBootstrapProcessOutput`: validates one machine-readable bootstrap process result.
 * - `buildTlsEnvironment` / `parseTlsEnvironment`: exact `/opt/osinara/tls/.env` contract.
 * - `usesOwnCertificate`: whether an address is a bare IP, which only our own certificate can serve.
 * - `OWN_CERTIFICATE_PATH` / `OWN_CERTIFICATE_KEY_PATH`: where that certificate lives on the server.
 * - `renderTraefikRoute`: the bundled Traefik route file for the chosen address.
 */
import { isIP } from "node:net";
import { basename } from "node:path";

import { z } from "zod";

import type { TlsMode } from "./contracts.js";
import { InstallerError } from "./errors.js";
import { TLS_DYNAMIC_DIR } from "./host-layout.js";

const IMAGE_DIGEST = "[0-9a-f]{64}";
const manifestSchema = z.object({
  commitSha: z.string().regex(/^[0-9a-f]{40}$/u),
  composeSha256: z.string().regex(/^[0-9a-f]{64}$/u),
  images: z.object({
    app: z.string().regex(new RegExp(`^ghcr\\.io/nyxandro/osinara-app@sha256:${IMAGE_DIGEST}$`, "u")),
    edge: z.string().regex(new RegExp(`^ghcr\\.io/nyxandro/osinara-edge@sha256:${IMAGE_DIGEST}$`, "u")),
    sandboxEgressProxy: z.string().regex(
      new RegExp(`^ghcr\\.io/nyxandro/osinara-sandbox-egress-proxy@sha256:${IMAGE_DIGEST}$`, "u"),
    ),
    sandboxRunner: z.string().regex(
      new RegExp(`^ghcr\\.io/nyxandro/osinara-sandbox-runner@sha256:${IMAGE_DIGEST}$`, "u"),
    ),
    sandboxRuntime: z.string().regex(
      new RegExp(`^ghcr\\.io/nyxandro/osinara-sandbox-runtime@sha256:${IMAGE_DIGEST}$`, "u"),
    ),
  }).strict(),
  schemaVersion: z.literal(1),
  version: z.string().regex(/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/u),
}).strict();

const bootstrapSchema = z.object({
  bootstrapCode: z.string().regex(/^[A-Za-z0-9_-]+$/u),
  bootstrapExpiresAt: z.iso.datetime({ offset: false }),
}).strict();

/** One-time code that turns the first person who sends it into the owner. */
export type OwnerBootstrapCode = z.infer<typeof bootstrapSchema>;

function parseManifest(bytes: Buffer, expectedVersion: string): z.infer<typeof manifestSchema> {
  try {
    const manifest = manifestSchema.parse(JSON.parse(bytes.toString("utf8")));
    if (manifest.version !== expectedVersion) throw new Error("release version mismatch");
    return manifest;
  } catch (error) {
    throw new InstallerError(
      "OSINARA_INSTALL_MANIFEST_INVALID",
      "Скачанные файлы установки не подходят к этой версии программы",
      { cause: error, hint: "Повторите команду установки: она скачает файлы заново" },
    );
  }
}

export function releaseAppImageFromManifest(bytes: Buffer, expectedVersion: string): string {
  return parseManifest(bytes, expectedVersion).images.app;
}

export function releaseEnvironmentFromManifest(
  bytes: Buffer,
  expectedVersion: string,
): Buffer {
  const manifest = parseManifest(bytes, expectedVersion);
  return Buffer.from([
    `OSINARA_APP_IMAGE=${manifest.images.app}`,
    `OSINARA_EDGE_IMAGE=${manifest.images.edge}`,
    `OSINARA_SANDBOX_EGRESS_PROXY_IMAGE=${manifest.images.sandboxEgressProxy}`,
    `OSINARA_SANDBOX_RUNNER_IMAGE=${manifest.images.sandboxRunner}`,
    `SANDBOX_RUNTIME_IMAGE=${manifest.images.sandboxRuntime}`,
    "",
  ].join("\n"), "utf8");
}

export function parseBootstrapProcessOutput(bytes: Buffer): OwnerBootstrapCode {
  try {
    return bootstrapSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch (error) {
    throw new InstallerError(
      "OSINARA_INSTALL_BOOTSTRAP_OUTPUT_INVALID",
      "Не удалось получить одноразовый код для ссылки владельца",
      { cause: error, hint: "Попробуйте ещё раз командой: osinara owner-bootstrap" },
    );
  }
}

const TLS_MODES: readonly TlsMode[] = ["managed", "external"];
// DNS limits: 63 characters per label, 253 for the whole name.
const DOMAIN_PATTERN = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/u;
const NUMERIC_LAST_LABEL_PATTERN = /\.\d+$/u;
const TRAEFIK_HOSTNAME_PLACEHOLDER = '{{ env "OSINARA_HOSTNAME" }}';
const TRAEFIK_LETSENCRYPT_PATTERN = /^( *)tls:\n +certResolver: letsencrypt$/mu;
/** `infra/traefik/compose.yaml` shows this Traefik the host's `TLS_DYNAMIC_DIR` under this path. */
const TRAEFIK_DYNAMIC_DIR = "/etc/traefik/dynamic";

/** Next to the routes, because Traefik sees no other folder; it reads only YAML and TOML there itself. */
export const OWN_CERTIFICATE_PATH = `${TLS_DYNAMIC_DIR}/osinara-ip-certificate.pem`;
export const OWN_CERTIFICATE_KEY_PATH = `${TLS_DYNAMIC_DIR}/osinara-ip-key.pem`;

export interface TlsEnvironment {
  readonly hostname: string;
  readonly mode: TlsMode;
}

/** No public authority gives our Traefik a certificate for a bare IP, so the server makes its own. */
export function usesOwnCertificate(hostname: string): boolean {
  return isIP(hostname) === 4;
}

function isDomain(hostname: string): boolean {
  return DOMAIN_PATTERN.test(hostname) && !NUMERIC_LAST_LABEL_PATTERN.test(hostname);
}

function isPublishable({ hostname, mode }: TlsEnvironment): boolean {
  // Someone else's proxy cannot present our certificate, so with it only a name makes sense.
  return isDomain(hostname) || (usesOwnCertificate(hostname) && mode === "managed");
}

/** Emits the exact two-line TLS env file read by Compose and by the operational commands. */
export function buildTlsEnvironment(input: TlsEnvironment): Buffer {
  if (!TLS_MODES.includes(input.mode) || !isPublishable(input)) {
    throw new InstallerError(
      "OSINARA_INSTALL_TLS_ENV_INVALID",
      `Не удалось подготовить настройки HTTPS: адрес ${JSON.stringify(input.hostname)} не подходит`,
    );
  }
  return Buffer.from(`OSINARA_HOSTNAME=${input.hostname}\nOSINARA_TLS_MODE=${input.mode}\n`, "utf8");
}

function invalidTlsEnvironment(reason: string): InstallerError {
  return new InstallerError(
    "OSINARA_OPERATION_TLS_ENV_INVALID",
    `Файл настроек HTTPS повреждён: ${reason}`,
    {
      hint: "В /opt/osinara/tls/.env должно быть ровно две строки: OSINARA_HOSTNAME=адрес бота и OSINARA_TLS_MODE=managed "
        + "(или external, если HTTPS обслуживает ваш собственный прокси)",
    },
  );
}

/**
 * Accepts only the exact two-line file: unknown entries and duplicates are rejected, and a missing
 * mode is an operator migration step, not a default.
 */
export function parseTlsEnvironment(bytes: Buffer): TlsEnvironment {
  const lines = bytes.toString("utf8").split("\n");
  if (lines.at(-1) === "") lines.pop();
  const values = new Map<string, string>();
  for (const line of lines) {
    const entry = /^(OSINARA_HOSTNAME|OSINARA_TLS_MODE)=([^\r\n]+)$/u.exec(line);
    if (!entry || values.has(entry[1]!)) throw invalidTlsEnvironment("в нём есть лишние или повторные строки");
    values.set(entry[1]!, entry[2]!);
  }
  const hostname = values.get("OSINARA_HOSTNAME");
  const mode = TLS_MODES.find((known) => known === values.get("OSINARA_TLS_MODE"));
  if (hostname === undefined) throw invalidTlsEnvironment("нет строки OSINARA_HOSTNAME");
  if (mode === undefined) throw invalidTlsEnvironment("нет строки OSINARA_TLS_MODE=managed или OSINARA_TLS_MODE=external");
  if (!isPublishable({ hostname, mode })) throw invalidTlsEnvironment(`адрес ${JSON.stringify(hostname)} не подходит`);
  return { hostname, mode };
}

/**
 * Writes the chosen address into the bundled Traefik route, so the file needs no environment: an
 * external proxy never receives `OSINARA_HOSTNAME`, and the managed one does not need it either.
 *
 * For a bare IP the request to Let's Encrypt is replaced by our own certificate. It becomes the default
 * one, because clients name no host when they connect to an IP address.
 */
export function renderTraefikRoute(template: Buffer, hostname: string): Buffer {
  const text = template.toString("utf8");
  const ownCertificate = usesOwnCertificate(hostname);
  if (
    !text.includes(TRAEFIK_HOSTNAME_PLACEHOLDER)
    || !TRAEFIK_LETSENCRYPT_PATTERN.test(text)
    || !(ownCertificate || isDomain(hostname))
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_BUNDLE_ENTRY_INVALID",
      `Не удалось подготовить правило HTTPS для адреса ${JSON.stringify(hostname)}: файлы установки повреждены`,
      { hint: "Повторите команду установки: она скачает файлы заново" },
    );
  }
  const route = text.replaceAll(TRAEFIK_HOSTNAME_PLACEHOLDER, hostname);
  if (!ownCertificate) return Buffer.from(route, "utf8");
  const store = [
    "tls:",
    "  stores:",
    "    default:",
    "      defaultCertificate:",
    `        certFile: ${TRAEFIK_DYNAMIC_DIR}/${basename(OWN_CERTIFICATE_PATH)}`,
    `        keyFile: ${TRAEFIK_DYNAMIC_DIR}/${basename(OWN_CERTIFICATE_KEY_PATH)}`,
    "",
  ].join("\n");
  return Buffer.from(`${route.replace(TRAEFIK_LETSENCRYPT_PATTERN, "$1tls: {}").trimEnd()}\n${store}`, "utf8");
}
