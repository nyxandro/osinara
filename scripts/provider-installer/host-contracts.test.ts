/**
 * Production host contract parser tests.
 *
 * Constructs covered:
 * - `releaseEnvironmentFromManifest`: validates schema-v1 image digests and exact release version.
 * - `parseBootstrapProcessOutput`: accepts only the machine-readable one-time code contract.
 * - `buildTlsEnvironment` / `parseTlsEnvironment`: exact TLS env file round trip and fail-closed parsing.
 * - `renderTraefikRoute`: the shipped route file for a name and for a bare IP address.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import {
  buildTlsEnvironment,
  OWN_CERTIFICATE_KEY_PATH,
  OWN_CERTIFICATE_PATH,
  parseBootstrapProcessOutput,
  parseTlsEnvironment,
  releaseEnvironmentFromManifest,
  renderTraefikRoute,
} from "./host-contracts.js";

const digest = (name: string, character: string): string =>
  `ghcr.io/nyxandro/${name}@sha256:${character.repeat(64)}`;

function manifest(extraImages: Record<string, string> = {}): Buffer {
  return Buffer.from(JSON.stringify({
    commitSha: "1".repeat(40),
    composeSha256: "2".repeat(64),
    images: {
      app: digest("osinara-app", "a"),
      edge: digest("osinara-edge", "c"),
      sandboxEgressProxy: digest("osinara-sandbox-egress-proxy", "d"),
      sandboxRunner: digest("osinara-sandbox-runner", "e"),
      sandboxRuntime: digest("osinara-sandbox-runtime", "f"),
      ...extraImages,
    },
    schemaVersion: 1,
    version: "0.15.3",
  }));
}

describe("production host contracts", () => {
  it("emits the five image references of the release for a fresh installation", () => {
    const environment = releaseEnvironmentFromManifest(manifest(), "0.15.3").toString("utf8");

    expect(environment).toBe([
      `OSINARA_APP_IMAGE=${digest("osinara-app", "a")}`,
      `OSINARA_EDGE_IMAGE=${digest("osinara-edge", "c")}`,
      `OSINARA_SANDBOX_EGRESS_PROXY_IMAGE=${digest("osinara-sandbox-egress-proxy", "d")}`,
      `OSINARA_SANDBOX_RUNNER_IMAGE=${digest("osinara-sandbox-runner", "e")}`,
      `SANDBOX_RUNTIME_IMAGE=${digest("osinara-sandbox-runtime", "f")}`,
      "",
    ].join("\n"));
  });

  it("rejects a manifest that names an image the release does not ship", () => {
    expect(() => releaseEnvironmentFromManifest(manifest({ extra: digest("osinara-app", "b") }), "0.15.3"))
      .toThrow("OSINARA_INSTALL_MANIFEST_INVALID");
  });

  it("rejects a manifest from another release", () => {
    expect(() => releaseEnvironmentFromManifest(manifest(), "0.15.4")).toThrow(
      "OSINARA_INSTALL_MANIFEST_INVALID",
    );
  });

  it("parses the exact bootstrap command JSON", () => {
    expect(parseBootstrapProcessOutput(Buffer.from(JSON.stringify({
      bootstrapCode: "bootstrap_secret-123",
      bootstrapExpiresAt: "2026-08-13T12:15:00.000Z",
    })))).toEqual({
      bootstrapCode: "bootstrap_secret-123",
      bootstrapExpiresAt: "2026-08-13T12:15:00.000Z",
    });
  });

  it("rejects extra bootstrap fields", () => {
    expect(() => parseBootstrapProcessOutput(Buffer.from(JSON.stringify({
      bootstrapCode: "bootstrap_secret-123",
      bootstrapExpiresAt: "2026-08-13T12:15:00.000Z",
      leaked: "unexpected",
    })))).toThrow("OSINARA_INSTALL_BOOTSTRAP_OUTPUT_INVALID");
  });
});

describe("tls environment contract", () => {
  it("round-trips hostname and mode through the exact two-line file", () => {
    const bytes = buildTlsEnvironment({ hostname: "bot.example.com", mode: "external" });

    expect(bytes.toString("utf8")).toBe("OSINARA_HOSTNAME=bot.example.com\nOSINARA_TLS_MODE=external\n");
    expect(parseTlsEnvironment(bytes)).toEqual({ hostname: "bot.example.com", mode: "external" });
  });

  it("rejects a legacy file without a mode instead of assuming managed Traefik", () => {
    expect(() => parseTlsEnvironment(Buffer.from("OSINARA_HOSTNAME=bot.example.com\n")))
      .toThrowError(expect.objectContaining({ code: "OSINARA_OPERATION_TLS_ENV_INVALID" }));
  });

  it.each(["OSINARA_HOSTNAME=bot.example.com\nOSINARA_TLS_MODE=caddy\n", "OSINARA_TLS_MODE=managed\n"])(
    "rejects an unknown mode or a missing hostname: %#",
    (text) => {
      expect(() => parseTlsEnvironment(Buffer.from(text)))
        .toThrowError(expect.objectContaining({ code: "OSINARA_OPERATION_TLS_ENV_INVALID" }));
    },
  );

  it.each([
    "OSINARA_HOSTNAME=a.example.com\nOSINARA_HOSTNAME=b.example.com\nOSINARA_TLS_MODE=managed\n",
    "OSINARA_HOSTNAME=a.example.com\nOSINARA_TLS_MODE=managed\nEXTRA=1\n",
    "OSINARA_HOSTNAME=a.example.com\nOSINARA_TLS_MODE=managed\n\n\n",
  ])("rejects duplicates, unknown entries and stray lines: %#", (text) => {
    expect(() => parseTlsEnvironment(Buffer.from(text)))
      .toThrowError(expect.objectContaining({ code: "OSINARA_OPERATION_TLS_ENV_INVALID" }));
  });

  it("accepts the two lines in either order", () => {
    expect(parseTlsEnvironment(Buffer.from("OSINARA_TLS_MODE=managed\nOSINARA_HOSTNAME=a.example.com\n")))
      .toEqual({ hostname: "a.example.com", mode: "managed" });
  });

  it("enforces DNS label and total length limits", () => {
    const longLabel = `${"a".repeat(64)}.example.com`;
    const longName = `${Array.from({ length: 5 }, () => "b".repeat(50)).join(".")}.example.com`;
    for (const hostname of [longLabel, longName]) {
      expect(() => buildTlsEnvironment({ hostname, mode: "managed" }))
        .toThrowError(expect.objectContaining({ code: "OSINARA_INSTALL_TLS_ENV_INVALID" }));
    }
    expect(() => buildTlsEnvironment({ hostname: `${"a".repeat(63)}.example.com`, mode: "managed" })).not.toThrow();
  });

  it("keeps a bare IP address only for our own Traefik, and refuses numbers that are not one", () => {
    const bytes = buildTlsEnvironment({ hostname: "8.8.4.4", mode: "managed" });
    expect(parseTlsEnvironment(bytes)).toEqual({ hostname: "8.8.4.4", mode: "managed" });
    for (const [hostname, mode] of [["8.8.4.4", "external"], ["8.8.4", "managed"], ["999.8.4.4", "managed"], ["::1", "managed"]] as const) {
      expect(() => buildTlsEnvironment({ hostname, mode }))
        .toThrowError(expect.objectContaining({ code: "OSINARA_INSTALL_TLS_ENV_INVALID" }));
      expect(() => parseTlsEnvironment(Buffer.from(`OSINARA_HOSTNAME=${hostname}\nOSINARA_TLS_MODE=${mode}\n`)))
        .toThrowError(expect.objectContaining({ code: "OSINARA_OPERATION_TLS_ENV_INVALID" }));
    }
  });

  it("refuses to build a file from an unsafe hostname", () => {
    expect(() => buildTlsEnvironment({ hostname: "bad host\nOSINARA_TLS_MODE=external", mode: "managed" }))
      .toThrowError(expect.objectContaining({ code: "OSINARA_INSTALL_TLS_ENV_INVALID" }));
  });
});

describe("renderTraefikRoute", () => {
  const template = readFileSync(new URL("../../infra/traefik/dynamic/osinara.yaml", import.meta.url));

  it.each(["bot.example.com", "8-8-4-4.sslip.io"])("asks Let's Encrypt for the name %s", (hostname) => {
    const route = renderTraefikRoute(template, hostname).toString("utf8");
    expect(route).toContain(`Host(\`${hostname}\`)`);
    expect(route).toContain("certResolver: letsencrypt");
    expect(route).not.toContain("defaultCertificate");
    expect(route).not.toContain("{{");
  });

  it("serves a bare IP with our certificate from the folder Traefik sees and never asks Let's Encrypt", () => {
    const route = renderTraefikRoute(template, "8.8.4.4").toString("utf8");
    const mount = readFileSync(new URL("../../infra/traefik/compose.yaml", import.meta.url), "utf8")
      .match(/(\/opt\/osinara\/tls\/dynamic):(\S+):ro/u)!;
    expect(route).toContain("Host(`8.8.4.4`)");
    expect(route).not.toContain("letsencrypt");
    expect(route).toContain("      tls: {}\n");
    expect(route).toContain(`\ntls:\n  stores:\n    default:\n      defaultCertificate:\n        certFile: ${OWN_CERTIFICATE_PATH.replace(mount[1]!, mount[2]!)}\n`);
    expect(route).toContain(`        keyFile: ${OWN_CERTIFICATE_KEY_PATH.replace(mount[1]!, mount[2]!)}\n`);
  });

  it("refuses a template without the expected places and an address that is neither a name nor an IP", () => {
    for (const [source, hostname] of [
      [Buffer.from("rule: 'Host(`x`)'\n"), "bot.example.com"],
      [Buffer.from('rule: \'Host(`{{ env "OSINARA_HOSTNAME" }}`)\'\n'), "8.8.4.4"],
      [template, "bad`) || Host(`other"],
    ] as const) {
      expect(() => renderTraefikRoute(source, hostname))
        .toThrowError(expect.objectContaining({ code: "OSINARA_INSTALL_BUNDLE_ENTRY_INVALID" }));
    }
  });
});
