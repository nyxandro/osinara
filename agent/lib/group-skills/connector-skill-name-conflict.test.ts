/**
 * A connector's skill that takes a core skill's name (#596).
 *
 * Constructs covered:
 * - A skill named as a core skill stops the skill catalog at start with `AGENT_CONNECTOR_CORE_NAME_CONFLICT`.
 * - A service skill named as a core service skill stops the service skills the same way.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ConnectorRuntime, InstalledConnector } from "../../connectors/host/contract.js";
import { defineConnector } from "../../connectors/host/contract.js";
import { defineTool } from "../../connectors/host/tools.js";

function connector(folder: string, runtime: ConnectorRuntime): InstalledConnector {
  return {
    declaration: defineConnector({
      approvalConsequences: [],
      infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
      name: "clash",
      noticeKinds: [],
      promptLines: {},
      routePaths: [],
      secretPatterns: [],
      tables: [],
      title: "Clash",
    }),
    folder,
    runtime: async () => ({ load: () => runtime }),
  };
}

function install(installed: InstalledConnector): void {
  vi.doMock("../../connectors/installed.js", () => ({ INSTALLED_CONNECTORS: [installed] }));
}

describe("connector skill named as the core's", () => {
  beforeEach(() => {
    vi.resetModules();
    vi.spyOn(console, "info").mockImplementation(() => undefined);
  });

  it("stops the skill catalog", async () => {
    install(connector("agent/connectors/test-support/core-skill-name", {}));

    await expect(import("./group-skill-catalog.js")).rejects.toThrow(/^AGENT_CONNECTOR_CORE_NAME_CONFLICT/u);
  });

  it("stops the service skills", async () => {
    const tool = defineTool({ description: "Clash tool.", execute: () => null, inputSchema: z.object({}).strict() });
    install(connector("agent/connectors/test-support/core-service-skill-name", {
      serviceSkills: [{ environments: new Set(["private"]), name: "schedules", tools: ["clash_tool"] }],
      tools: [{ child: "none", definition: tool, name: "clash_tool", privateQuestion: "none", scenario: false, zones: new Set(["owner"]) }],
    }));

    await expect(import("../family-skills/service-skills.js")).rejects.toThrow(/^AGENT_CONNECTOR_CORE_NAME_CONFLICT/u);
  });
});
