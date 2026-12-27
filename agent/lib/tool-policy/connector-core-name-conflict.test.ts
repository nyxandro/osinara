/**
 * A connector tool named like a core tool stops the start (#596).
 *
 * Constructs covered:
 * - The core's surfaces refuse to build when a loaded connector names a tool like one of the core's; the
 *   error names the tool, so the build never reaches a release.
 */
import { describe, expect, it, vi } from "vitest";

import { defineConnector } from "../../connectors/host/contract.js";

vi.mock("../../connectors/installed.js", () => ({
  INSTALLED_CONNECTORS: [{
    declaration: defineConnector({
      approvalConsequences: [],
      infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
      name: "clash",
      noticeKinds: [],
      promptLines: {},
      routePaths: [],
      secretPatterns: [],
      tables: [],
      title: "Совпадение имён",
    }),
    folder: "agent/connectors/test-support",
    runtime: () => import("../../connectors/test-support/core-name-runtime.js"),
  }],
}));

// The first load of the whole tool surface alone takes seconds, more on a busy machine.
const SURFACE_LOAD_TIMEOUT_MS = 60_000;

describe("a connector tool named like a core tool", () => {
  it("stops the surfaces from building at start", { timeout: SURFACE_LOAD_TIMEOUT_MS }, async () => {
    await expect(import("./mode-tool-surface.js")).rejects.toMatchObject({
      code: "AGENT_CONNECTOR_CORE_NAME_CONFLICT",
      message: expect.stringContaining("web_search"),
    });
  });
});
