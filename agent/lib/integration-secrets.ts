/**
 * Connector secrets under the integration key (#596).
 *
 * Exports:
 * - `SealedSecret`: the stored AES-256-GCM components.
 * - `integrationKey`: the configured key as is, for a connector that keeps its existing format.
 * - `sealConnectorSecret`, `openConnectorSecret`: a secret bound to its connector's name.
 *
 * A new connector's secrets are encrypted under a key derived from the integration key for this purpose
 * (HKDF), and the connector's name is the associated data: a row of one connector copied into another's
 * table does not open there. Both fail fast when the key is absent or malformed; nothing is stored
 * unencrypted in its place.
 */
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

const ENVIRONMENT_NAME = "INTEGRATION_TOKEN_ENCRYPTION_KEY";
const ALGORITHM = "aes-256-gcm";
const AUTH_TAG_BYTES = 16;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const SECRET_KEY_INFO = "osinara-connector-secret-v1";

export interface SealedSecret {
  readonly authTag: string;
  readonly ciphertext: string;
  readonly nonce: string;
}

export function integrationKey(): string {
  const encoded = process.env[ENVIRONMENT_NAME];
  if (!encoded) throw new Error(`AGENT_INTEGRATION_KEY_MISSING: ${ENVIRONMENT_NAME} is not configured`);
  const key = Buffer.from(encoded, "base64");
  if (key.byteLength !== KEY_BYTES || key.toString("base64") !== encoded) {
    throw new Error(`AGENT_INTEGRATION_KEY_INVALID: ${ENVIRONMENT_NAME} must be 32 bytes in base64`);
  }
  return encoded;
}

function secretKey(): Buffer {
  return Buffer.from(hkdfSync("sha256", Buffer.from(integrationKey(), "base64"), Buffer.alloc(0), SECRET_KEY_INFO, KEY_BYTES));
}

function associatedData(connector: string): Buffer {
  return Buffer.from(`connector:${connector}`, "utf8");
}

export function sealConnectorSecret(connector: string, plaintext: string): SealedSecret {
  const key = secretKey();
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: AUTH_TAG_BYTES });
  cipher.setAAD(associatedData(connector));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return {
    authTag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
    nonce: nonce.toString("base64"),
  };
}

export function openConnectorSecret(connector: string, sealed: SealedSecret): string {
  const decipher = createDecipheriv(ALGORITHM, secretKey(), Buffer.from(sealed.nonce, "base64"), { authTagLength: AUTH_TAG_BYTES });
  decipher.setAAD(associatedData(connector));
  decipher.setAuthTag(Buffer.from(sealed.authTag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(sealed.ciphertext, "base64")), decipher.final()]).toString("utf8");
}
