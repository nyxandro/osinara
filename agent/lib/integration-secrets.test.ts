/**
 * Connector secrets under the integration key.
 *
 * Constructs covered:
 * - A sealed secret opens only for the connector that sealed it.
 * - A missing or malformed key fails fast with its code, before anything is sealed.
 */
import { afterEach, describe, expect, it } from "vitest";

import { integrationKey, openConnectorSecret, sealConnectorSecret } from "./integration-secrets.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const saved = process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;

afterEach(() => {
  if (saved === undefined) delete process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
  else process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = saved;
});

describe("connector secrets", () => {
  it("opens a secret only for the connector that sealed it", () => {
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = KEY;
    const sealed = sealConnectorSecret("alpha", "https://portal.example/rest/1/secret/");
    expect(sealed.ciphertext).not.toContain("secret");
    expect(openConnectorSecret("alpha", sealed)).toBe("https://portal.example/rest/1/secret/");
    expect(() => openConnectorSecret("beta", sealed)).toThrow();
  });

  it("rejects a sealed secret whose ciphertext was changed", () => {
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = KEY;
    const sealed = sealConnectorSecret("alpha", "value");
    const tampered = { ...sealed, ciphertext: Buffer.from("other").toString("base64") };
    expect(() => openConnectorSecret("alpha", tampered)).toThrow();
  });

  it("fails fast without the key or with a key of the wrong length", () => {
    delete process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY;
    expect(() => integrationKey()).toThrow(/AGENT_INTEGRATION_KEY_MISSING/u);
    expect(() => sealConnectorSecret("alpha", "value")).toThrow(/AGENT_INTEGRATION_KEY_MISSING/u);
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = Buffer.alloc(16, 1).toString("base64");
    expect(() => integrationKey()).toThrow(/AGENT_INTEGRATION_KEY_INVALID/u);
  });

  it("gives the key as configured, for a connector's existing format", () => {
    process.env.INTEGRATION_TOKEN_ENCRYPTION_KEY = KEY;
    expect(integrationKey()).toBe(KEY);
  });
});
