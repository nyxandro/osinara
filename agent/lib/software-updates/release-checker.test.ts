/**
 * Application software update checker tests.
 *
 * Constructs covered:
 * - No owner means no durable proposal and no Telegram delivery.
 * - A unique target version creates and delivers exactly one proposal.
 * - Existing target versions suppress all repeated prompts.
 * - A version offered again after an undelivered proposal is delivered and logged as such (#604).
 */
import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { createSoftwareUpdateChecker } from "./release-checker.js";
import type { SoftwareUpdateManifest } from "./types.js";

const manifest: SoftwareUpdateManifest = {
  commitSha: "b".repeat(40),
  composeSha256: "c".repeat(64),
  images: {
    app: `ghcr.io/nyxandro/osinara-app@sha256:${"a".repeat(64)}`,
    edge: `ghcr.io/nyxandro/osinara-edge@sha256:${"a".repeat(64)}`,
    sandboxEgressProxy:
      `ghcr.io/nyxandro/osinara-sandbox-egress-proxy@sha256:${"a".repeat(64)}`,
    sandboxRunner: `ghcr.io/nyxandro/osinara-sandbox-runner@sha256:${"a".repeat(64)}`,
    sandboxRuntime: `ghcr.io/nyxandro/osinara-sandbox-runtime@sha256:${"a".repeat(64)}`,
  },
  schemaVersion: 1,
  version: "0.2.0",
};
const release = {
  manifest,
  releaseUrl: "https://github.com/nyxandro/osinara/releases/tag/v0.2.0",
  version: "0.2.0",
};
const owner = {
  familyId: "family-1",
  telegramUserId: "101",
  userId: "owner-1",
};

function dependencies() {
  return {
    createCallbackToken: vi.fn(() => "callback-secret"),
    currentVersion: "0.1.0",
    deliverProposal: vi.fn().mockResolvedValue(undefined),
    releaseClient: { latestNewerThan: vi.fn().mockResolvedValue(release) },
    repository: {
      findCurrentOwner: vi.fn().mockResolvedValue(owner),
      prepareProposal: vi.fn().mockResolvedValue({ proposalId: "proposal-1", status: "created", undeliveredBefore: 0 }),
    },
  };
}

describe("software update checker", () => {
  it("does nothing when no current owner exists", async () => {
    const values = dependencies();
    values.repository.findCurrentOwner.mockResolvedValue(null);
    const check = createSoftwareUpdateChecker(values);

    await expect(check()).resolves.toBe("no_owner");

    expect(values.releaseClient.latestNewerThan).toHaveBeenCalledWith("0.1.0");
    expect(values.repository.prepareProposal).not.toHaveBeenCalled();
    expect(values.deliverProposal).not.toHaveBeenCalled();
  });

  it("prepares token hash durably before delivering one proposal", async () => {
    const values = dependencies();
    const check = createSoftwareUpdateChecker(values);

    await expect(check()).resolves.toBe("proposed");

    expect(values.repository.prepareProposal).toHaveBeenCalledWith({
      callbackTokenHash: createHash("sha256").update("callback-secret").digest("hex"),
      owner,
      release,
    });
    expect(values.deliverProposal).toHaveBeenCalledWith({
      callbackToken: "callback-secret",
      owner,
      proposalId: "proposal-1",
      release,
    });
  });

  it("does not redeliver an existing target version", async () => {
    const values = dependencies();
    values.repository.prepareProposal.mockResolvedValue({ status: "duplicate" });
    const check = createSoftwareUpdateChecker(values);

    await expect(check()).resolves.toBe("duplicate");

    expect(values.deliverProposal).not.toHaveBeenCalled();
  });

  it("delivers a version again after its proposal did not reach the owner, and logs it", async () => {
    const values = dependencies();
    values.repository.prepareProposal.mockResolvedValue({ proposalId: "proposal-2", status: "created", undeliveredBefore: 2 });
    const info = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const check = createSoftwareUpdateChecker(values);

    await expect(check()).resolves.toBe("proposed");

    expect(values.deliverProposal).toHaveBeenCalledWith(expect.objectContaining({ proposalId: "proposal-2" }));
    expect(info.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
      code: "AGENT_SOFTWARE_UPDATE_REDELIVERY",
      proposalId: "proposal-2",
      targetVersion: "0.2.0",
      undeliveredBefore: 2,
    });
    info.mockRestore();
  });
});
