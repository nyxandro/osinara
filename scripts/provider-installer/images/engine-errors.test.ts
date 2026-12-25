/**
 * Docker Engine failure classification tests. The messages are real ones or built from the format
 * strings of the Engine, containerd and Go sources.
 *
 * Constructs covered:
 * - `engineErrorFromMessage`: kind, whether another attempt makes sense, the wait the registry asked for.
 */
import { describe, expect, it } from "vitest";

import { engineErrorFromMessage } from "./engine-errors.js";

describe("engineErrorFromMessage", () => {
  it.each([
    ["Get \"https://registry-1.docker.io/v2/\": dial tcp: lookup registry-1.docker.io: no such host", 500],
    ["Get \"https://ghcr.io/v2/\": net/http: request canceled while waiting for connection (Client.Timeout exceeded while awaiting headers)", 500],
    ["failed to resolve reference \"ghcr.io/a/b@sha256:0\": failed to do request: Head \"https://ghcr.io/v2/a/b\": net/http: TLS handshake timeout", 500],
    ["failed to copy: httpReadSeeker: failed open: unexpected status code https://ghcr.io/v2/a/blobs/sha256:0: 502 Bad Gateway", undefined],
    ["received unexpected HTTP status: 503 Service Unavailable", undefined],
    ["short read: expected 506000000 bytes but got 1024: unexpected EOF", undefined],
    ["read tcp 10.0.0.2:4431->140.82.121.34:443: read: connection reset by peer", undefined],
    ["filesystem layer verification failed for digest sha256:0", undefined],
  ])("treats a broken connection as worth another try: %s", (message, status) => {
    expect(engineErrorFromMessage(message, status)).toMatchObject({ kind: "network", transient: true });
  });

  it.each([
    ["failed to register layer: write /usr/lib/libx.so: no space left on device", undefined, "no-space"],
    ["failed to extract layer (application/vnd.oci.image.layer.v1.tar+gzip): write /a: no space left on device: unknown", 500, "no-space"],
    ["pull access denied for a/b, repository does not exist or may require 'docker login'", 404, "access-denied"],
    ["error from registry: denied", 403, "access-denied"],
    ["unexpected status from GET request to https://auth.docker.io/token: 403 Forbidden", 500, "access-denied"],
    ["manifest for a/b:1 not found: manifest unknown: manifest unknown", 404, "not-found"],
    ["no matching manifest for linux/arm64/v8 in the manifest list entries", undefined, "not-found"],
    ["failed to register layer: open /var/lib/docker/x: permission denied", undefined, "engine-failure"],
    ["failed to register layer: read-only file system", undefined, "engine-failure"],
  ] as const)("does not repeat what cannot succeed: %s", (message, status, kind) => {
    expect(engineErrorFromMessage(message, status)).toMatchObject({ kind, transient: false });
  });

  it("repeats an unknown failure of the Engine itself", () => {
    expect(engineErrorFromMessage("something new", 500)).toMatchObject({ kind: "engine-failure", transient: true });
  });

  it.each([
    ["toomanyrequests: retry-after: 209.5ms, allowed: 44000/minute", 209.5],
    ["toomanyrequests: retry-after: 1m30s", 90_000],
    ["toomanyrequests: retry-after: 7", 7_000],
    ["toomanyrequests: retry-after: 500µs, allowed: 1/minute", 0.5],
    ["toomanyrequests: You have reached your unauthenticated pull rate limit.", null],
  ])("reads how long the registry asks to wait: %s", (message, retryAfterMs) => {
    expect(engineErrorFromMessage(message)).toMatchObject({ kind: "rate-limit", retryAfterMs, transient: true });
  });

  it("does not keep the signature of a download link", () => {
    const error = engineErrorFromMessage(
      'Get "https://pkg-containers.githubusercontent.com/ghcr1/blobs/sha256:0?se=2026&sig=c2VjcmV0": dial tcp: i/o timeout',
    );

    expect(error.message).not.toContain("c2VjcmV0");
    expect(error.message).toContain("pkg-containers.githubusercontent.com/ghcr1");
    expect(error.message).toContain("i/o timeout");
  });
});
