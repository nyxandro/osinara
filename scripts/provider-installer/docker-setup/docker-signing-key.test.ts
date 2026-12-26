/**
 * Docker's signing key.
 *
 * Constructs covered:
 * - The shipped text is exactly the key whose fingerprint Docker publishes. The fingerprint is computed
 *   here by the rule of RFC 4880 (12.2) from the primary key packet, not compared with a constant only.
 */
import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { DOCKER_SIGNING_KEY } from "./docker-signing-key.js";

/** From Docker's documentation and installation script. */
const PUBLISHED_FINGERPRINT = "9DC8 5822 9FC7 DD38 854A E2D8 8D81 803C 0EBF CD88";

describe("Docker signing key", () => {
  it("is the key Docker publishes", () => {
    const armored = /-----BEGIN PGP PUBLIC KEY BLOCK-----\n\n([\s\S]+?)\n=[^\n]+\n-----END PGP PUBLIC KEY BLOCK-----\n$/u
      .exec(DOCKER_SIGNING_KEY)?.[1];
    const packets = Buffer.from(armored!, "base64");
    // 0x99: a public key packet whose length follows in two bytes.
    expect(packets[0]).toBe(0x99);
    const primaryKey = packets.subarray(0, 3 + packets.readUInt16BE(1));
    const fingerprint = createHash("sha1").update(primaryKey).digest("hex").toUpperCase();

    expect(fingerprint).toBe(PUBLISHED_FINGERPRINT.replaceAll(" ", ""));
  });
});
