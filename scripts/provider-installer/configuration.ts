/**
 * Provider installer configuration primitives.
 *
 * Exports:
 * - `generateInternalSecrets`: independent required internal credentials.
 * - `buildOwnerBootstrapOutput`: stable post-install owner deep-link contract.
 */
import type { InternalSecrets, OwnerBootstrapOutput } from "./contracts.js";
import { InstallerError } from "./errors.js";

const INTERNAL_SECRET_MINIMUM_LENGTH = 32;
const BOOTSTRAP_CODE_PATTERN = /^[A-Za-z0-9_-]+$/u;
const TELEGRAM_USERNAME_PATTERN = /^[A-Za-z0-9_]{5,32}$/u;

export function generateInternalSecrets(
  generate: (purpose: string) => string,
): InternalSecrets {
  const secrets: InternalSecrets = {
    invitationSigningSecret: generate("invitation-signing-secret"),
    postgresPassword: generate("postgres-password"),
    // 32 random bytes in base64url, the form the API key encryption accepts as the key itself.
    sandboxApiKeyEncryptionKey: generate("sandbox-api-key-encryption-key"),
    telegramWebhookSecretToken: generate("telegram-webhook-secret-token"),
  };
  const values = Object.values(secrets);
  if (
    values.some((value) => value.length < INTERNAL_SECRET_MINIMUM_LENGTH || /\s/u.test(value)) ||
    new Set(values).size !== values.length
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_SECRET_GENERATION_FAILED",
      "Не удалось создать независимые внутренние секреты требуемой длины",
    );
  }
  return secrets;
}

export function buildOwnerBootstrapOutput(input: {
  botUsername: string;
  code: string;
  expiresAt: string;
}): OwnerBootstrapOutput {
  const expiresAt = new Date(input.expiresAt);
  if (
    !TELEGRAM_USERNAME_PATTERN.test(input.botUsername) ||
    !BOOTSTRAP_CODE_PATTERN.test(input.code) ||
    Number.isNaN(expiresAt.getTime()) ||
    expiresAt.toISOString() !== input.expiresAt
  ) {
    throw new InstallerError(
      "OSINARA_INSTALL_BOOTSTRAP_OUTPUT_INVALID",
      "Executor вернул некорректные данные первичной привязки владельца",
    );
  }
  return {
    code: "OSINARA_OWNER_BOOTSTRAP_READY",
    expiresAt: input.expiresAt,
    url: `https://t.me/${input.botUsername}?start=${encodeURIComponent(input.code)}`,
  };
}
