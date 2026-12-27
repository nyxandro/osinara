/**
 * Image reference tests.
 *
 * Constructs covered:
 * - `parseImageReference`: what the Engine is asked for and which storage a person is told about.
 */
import { describe, expect, it } from "vitest";

import { parseImageReference } from "./image-reference.js";

const DIGEST = `sha256:${"a1".repeat(32)}`;

describe("parseImageReference", () => {
  it("lets the digest win over the tag, as the official client does", () => {
    expect(parseImageReference(`pgvector/pgvector:pg17@${DIGEST}`)).toMatchObject({
      lookup: `pgvector/pgvector@${DIGEST}`,
      name: "pgvector/pgvector",
      registry: { title: "Docker Hub" },
      selector: DIGEST,
    });
    expect(parseImageReference(`ghcr.io/nyxandro/osinara@${DIGEST}`)).toMatchObject({
      name: "ghcr.io/nyxandro/osinara",
      registry: { title: "GitHub" },
      selector: DIGEST,
    });
  });

  it("does not take a registry port for a tag", () => {
    expect(parseImageReference("registry.example:5000/app:1.2")).toMatchObject({
      lookup: "registry.example:5000/app:1.2",
      name: "registry.example:5000/app",
      registry: { hosts: ["registry.example:5000"] },
      selector: "1.2",
    });
    expect(parseImageReference("traefik:v3.7.12").registry.title).toBe("Docker Hub");
  });

  it.each([
    "traefik",
    "registry.example:5000/app",
    "ghcr.io/nyxandro/osinara@sha256:short",
    `name@${DIGEST}@${DIGEST}`,
    "name:tag/../../info",
    "UPPER:tag",
    "",
  ])("refuses %j instead of downloading something else", (reference) => {
    expect(() => parseImageReference(reference)).toThrow(
      expect.objectContaining({ code: "OSINARA_INSTALL_IMAGE_REFERENCE_INVALID" }),
    );
  });
});
