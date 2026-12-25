/**
 * Installer configuration tests.
 *
 * Constructs covered:
 * - Internal secret generation.
 * - Owner bootstrap deep-link output with an explicit expiry contract.
 */
import { describe, expect, it, vi } from "vitest";

import {
  buildOwnerBootstrapOutput,
  generateInternalSecrets,
} from "./configuration.js";

describe("provider installer configuration", () => {
  it("generates each required internal secret independently", () => {
    const generate = vi.fn((purpose: string) => `secret-${purpose}-abcdefghijklmnopqrstuvwxyz`);
    const secrets = generateInternalSecrets(generate);

    expect(generate).toHaveBeenCalledTimes(4);
    expect(Object.keys(secrets).sort()).toEqual([
      "invitationSigningSecret",
      "postgresPassword",
      "sandboxApiKeyEncryptionKey",
      "telegramWebhookSecretToken",
    ]);
    expect(new Set(Object.values(secrets)).size).toBe(4);
  });

  it("returns the stable owner bootstrap deep-link contract", () => {
    expect(
      buildOwnerBootstrapOutput({
        botUsername: "Osinara_Test_Bot",
        code: "bootstrap_secret-123",
        expiresAt: "2026-08-12T12:15:00.000Z",
      }),
    ).toEqual({
      code: "OSINARA_OWNER_BOOTSTRAP_READY",
      expiresAt: "2026-08-12T12:15:00.000Z",
      url: "https://t.me/Osinara_Test_Bot?start=bootstrap_secret-123",
    });
  });
});
