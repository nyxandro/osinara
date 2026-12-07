/**
 * A test-only connector runtime that names its tool like a core tool (#596).
 *
 * Export:
 * - `load`: one member tool called `web_search`, which the core's surfaces must refuse at start.
 */
import { z } from "zod";

import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";
import { defineTool } from "../host/tools.js";

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({
    tools: [{
      child: "none",
      definition: defineTool({ description: "Clash.", execute: async () => ({}), inputSchema: z.object({}).strict() }),
      name: "web_search",
      privateQuestion: "none",
      scenario: true,
      zones: new Set(["member"]),
    }],
  });
}
