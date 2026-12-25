/**
 * Contents of the files an installation writes to `/opt/osinara`.
 *
 * Exports:
 * - `ReleaseBundle` / `openReleaseBundle`: the verified release archive, read once.
 * - `ChosenAddress`: where Telegram will find this server.
 * - `releaseFiles` / `tlsFiles`: the release and HTTPS files for that address.
 * - `buildEnvironment`: `.env`, a closed set of secrets and bindings of this server.
 * - `replaceEnvironmentAddress`: the same file for another address; every other byte is kept.
 * - `environmentValue`: one value of `.env` or `release.env`.
 * - `buildModelConfig`: the reviewed model configuration the agent starts with.
 */
import { createHash } from "node:crypto";

import { buildModelProviderConfig } from "../../../agent/lib/provider-catalog/model-provider-config-builder.js";
import type { AddressKind, InternalSecrets, ReleaseAssets, TlsMode } from "../contracts.js";
import { InstallerError } from "../errors.js";
import {
  buildTlsEnvironment,
  releaseEnvironmentFromManifest,
  renderTraefikRoute,
} from "../host-contracts.js";
import { readInstallationBundle } from "../installation-bundle.js";
import type { ModelSetupResult } from "../model-setup.js";
import type { ReleaseFiles, TlsFile } from "../state/stage-directory.js";

const SECRET_FILE_MODE = 0o600;
const PUBLIC_FILE_MODE = 0o644;
const ADDRESS_LINE_PATTERN = /^PUBLIC_BASE_URL='[^'\n]*'$/mu;

export interface ReleaseBundle {
  readonly compose: Buffer;
  readonly manifest: Buffer;
  readonly traefikCompose: Buffer;
  readonly traefikRoute: Buffer;
  readonly version: string;
}

export interface ChosenAddress {
  readonly hostname: string;
  readonly kind: AddressKind;
  readonly tlsMode: TlsMode;
}

export async function openReleaseBundle(assets: ReleaseAssets): Promise<ReleaseBundle> {
  if (createHash("sha256").update(assets.archive).digest("hex") !== assets.archiveSha256) {
    throw new InstallerError(
      "OSINARA_INSTALL_RELEASE_CHECKSUM_MISMATCH",
      "Файлы установки скачались с ошибкой: их контрольная сумма не совпала",
      { hint: "Повторите команду установки: она скачает файлы заново" },
    );
  }
  const files = await readInstallationBundle(assets.archive);
  const requireFile = (name: string): Buffer => {
    const bytes = files.get(`installation/${name}`);
    if (bytes === undefined) throw new Error(`the release archive has no ${name}`);
    return bytes;
  };
  return {
    compose: requireFile("compose.production.yaml"),
    manifest: requireFile("osinara-deployment.json"),
    traefikCompose: requireFile("traefik-compose.yaml"),
    traefikRoute: requireFile("traefik-osinara.yaml"),
    version: assets.version,
  };
}

export function releaseFiles(bundle: ReleaseBundle): ReleaseFiles {
  return {
    compose: bundle.compose,
    environment: releaseEnvironmentFromManifest(bundle.manifest, bundle.version),
    manifest: bundle.manifest,
    version: bundle.version,
  };
}

/** An external proxy still gets the route file: a proxy that is a Traefik can mount it. */
export function tlsFiles(bundle: ReleaseBundle, { hostname, tlsMode }: ChosenAddress): TlsFile[] {
  return [
    { bytes: buildTlsEnvironment({ hostname, mode: tlsMode }), mode: SECRET_FILE_MODE, path: ".env" },
    ...(tlsMode === "managed" ? [{ bytes: bundle.traefikCompose, mode: PUBLIC_FILE_MODE, path: "compose.yaml" }] : []),
    { bytes: renderTraefikRoute(bundle.traefikRoute, hostname), mode: PUBLIC_FILE_MODE, path: "dynamic/osinara.yaml" },
  ];
}

export interface EnvironmentValues {
  readonly botToken: string;
  readonly botUsername: string;
  readonly groqApiKey: string | null;
  readonly hostname: string;
  readonly modelApiKey: string;
  readonly publicIpv4: string;
  readonly secrets: InternalSecrets;
}

function environmentLine(name: string, value: string): string {
  if (!value || /['\r\n\0]/u.test(value)) {
    throw new InstallerError(
      "OSINARA_INSTALL_ENVIRONMENT_VALUE_INVALID",
      `Значение ${name} нельзя записать в настройки: в нём есть кавычка или перенос строки`,
      { hint: "Скопируйте ключ ещё раз, без кавычек, и начните установку заново" },
    );
  }
  // Compose treats single-quoted env-file values literally, including `$` and backslashes.
  return `${name}='${value}'`;
}

/** Produces a closed environment file with only secrets and genuine environment-specific values. */
export function buildEnvironment(values: EnvironmentValues): Buffer {
  const { secrets } = values;
  const entries: ReadonlyArray<readonly [string, string]> = [
    ["DATABASE_URL", `postgresql://osinara:${secrets.postgresPassword}@postgres:5432/osinara`],
    ["INVITATION_SIGNING_SECRET", secrets.invitationSigningSecret],
    ["MODEL_API_KEY", values.modelApiKey],
    // The address the installer found is this server's own: sandboxes never reach it (#560).
    ["OSINARA_SERVER_ADDRESSES", values.publicIpv4],
    ["POSTGRES_PASSWORD", secrets.postgresPassword],
    ["PUBLIC_BASE_URL", `https://${values.hostname}`],
    ["SANDBOX_API_KEY_ENCRYPTION_KEY", secrets.sandboxApiKeyEncryptionKey],
    ["TELEGRAM_BOT_TOKEN", values.botToken],
    ["TELEGRAM_BOT_USERNAME", values.botUsername],
    ["TELEGRAM_WEBHOOK_SECRET_TOKEN", secrets.telegramWebhookSecretToken],
    ...(values.groqApiKey === null ? [] : [["GROQ_API_KEY", values.groqApiKey] as const]),
  ];
  return Buffer.from(`${entries.map(([name, value]) => environmentLine(name, value)).join("\n")}\n`, "utf8");
}

export function replaceEnvironmentAddress(environment: Buffer, hostname: string): Buffer {
  const text = environment.toString("utf8");
  if (!ADDRESS_LINE_PATTERN.test(text)) {
    throw new InstallerError(
      "OSINARA_OPERATION_ENVIRONMENT_INVALID",
      "В файле /opt/osinara/.env нет строки с адресом бота (PUBLIC_BASE_URL)",
      { hint: "Повторите команду установки и выберите «Начать заново»" },
    );
  }
  const line = environmentLine("PUBLIC_BASE_URL", `https://${hostname}`);
  return Buffer.from(text.replace(ADDRESS_LINE_PATTERN, () => line), "utf8");
}

export function environmentValue(environment: Buffer, name: string): string {
  const value = new RegExp(`^${name}=(['"]?)([^'"\\r\\n]+)\\1$`, "mu").exec(environment.toString("utf8"))?.[2];
  if (value === undefined) {
    throw new InstallerError(
      "OSINARA_OPERATION_ENVIRONMENT_INVALID",
      `В настройках установки нет обязательной строки ${name}`,
      { hint: "Повторите команду установки и выберите «Начать заново»" },
    );
  }
  return value;
}

export function buildModelConfig(
  { model, provider, reasoning }: Pick<ModelSetupResult, "model" | "provider" | "reasoning">,
  voiceEnabled: boolean,
): Buffer {
  const config = buildModelProviderConfig(
    provider, { ...model, reasoningOptions: [...model.reasoningOptions] }, reasoning, voiceEnabled,
  );
  return Buffer.from(`${JSON.stringify(config, null, 2)}\n`, "utf8");
}
