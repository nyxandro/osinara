/**
 * Temporary guard of the connector-system move (#596): the tool surfaces the model sees stay the same.
 *
 * Constructs covered:
 * - Every trusted surface (owner, family member, family group; live and scheduled), every delegated
 *   view and an external group with every right keep the same set of tools.
 * - Every tool keeps its description and input schema byte for byte, as the provider receives them.
 *
 * The order of tools is left out on purpose: the move places connector tools after the core's once.
 * Wording is otherwise checked by reading the diff (the project's rule), so this file and its
 * baseline are removed before the release that completes the move.
 */
import { asSchema } from "ai";
import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";

// The surfaces depend on the model's image input and on the GIF search key of the process; both are
// fixed here so the baseline is the same on every machine.
vi.mock("../lib/model-vision-availability.js", () => ({ MODEL_VISION_AVAILABLE: true }));
vi.mock("../lib/gifs/gif-reply-availability.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../lib/gifs/gif-reply-availability.js")>(),
  GIF_REPLIES_AVAILABLE: true,
}));

import type { ToolDefinition, ToolInputSchema } from "../runtime/tool.js";
import { guestToolCatalog } from "../lib/guests/guest-tool-surface.js";
import { EXTERNAL_GROUP_TOOL_NAMES } from "../lib/tool-policy/group-tool-catalog.js";
import { buildModeToolSurface, buildSubagentToolSurface, type ModeToolSurfaceInput } from "../lib/tool-policy/mode-tool-surface.js";

type AnyToolDefinition = ToolDefinition<any, any>;

const SURFACES: Readonly<Record<string, ModeToolSurfaceInput>> = {
  "family-group": { environment: "family" },
  "family-group-scheduled": { environment: "family", scheduledRun: true },
  member: { environment: "private", owner: false },
  "member-scheduled": { environment: "private", owner: false, scheduledRun: true },
  owner: { environment: "private", owner: true },
  "owner-scheduled": { environment: "private", owner: true, scheduledRun: true },
  external: { capabilities: new Set(EXTERNAL_GROUP_TOOL_NAMES), environment: "external", includeApplicationCore: true },
  "external-scheduled": {
    capabilities: new Set(EXTERNAL_GROUP_TOOL_NAMES),
    environment: "external",
    includeApplicationCore: true,
    scheduledHistory: true,
    scheduledRun: true,
  },
};

const SUBAGENT_VIEWS: Readonly<Record<string, ModeToolSurfaceInput>> = {
  "subagent-family-group": { environment: "family" },
  "subagent-member": { environment: "private", owner: false },
  "subagent-owner": { environment: "private", owner: true },
  "subagent-external": { capabilities: new Set(EXTERNAL_GROUP_TOOL_NAMES), environment: "external", includeApplicationCore: true },
};

function isStandardSchema(schema: ToolInputSchema): boolean {
  return typeof schema === "object" && schema !== null && "~standard" in schema;
}

async function descriptor(definition: AnyToolDefinition): Promise<unknown> {
  const inputSchema = isStandardSchema(definition.inputSchema)
    ? await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema
    : definition.inputSchema;
  return { description: definition.description, inputSchema };
}

async function snapshot(): Promise<unknown> {
  const descriptors: Record<string, unknown> = {};
  const surfaces: Record<string, string[]> = {};
  const record = async (key: string, surface: Readonly<Record<string, AnyToolDefinition>>): Promise<void> => {
    const entries: string[] = [];
    for (const [name, definition] of Object.entries(surface)) {
      const value = await descriptor(definition);
      // One tool may differ between surfaces; the short hash names each variant once.
      const id = `${name}#${createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 12)}`;
      descriptors[id] = value;
      entries.push(id);
    }
    surfaces[key] = entries.sort();
  };
  for (const [key, input] of Object.entries(SURFACES)) await record(key, buildModeToolSurface(input));
  for (const [key, input] of Object.entries(SUBAGENT_VIEWS)) await record(key, buildSubagentToolSurface(input));
  return {
    descriptors: Object.fromEntries(Object.entries(descriptors).sort(([left], [right]) => (left < right ? -1 : 1))),
    guestCatalog: [...guestToolCatalog()],
    surfaces,
  };
}

describe("tool surfaces through the connector-system move", () => {
  it("keeps every surface's tool set and every tool's descriptor", async () => {
    await expect(JSON.stringify(await snapshot(), null, 2) + "\n").toMatchFileSnapshot("./surface-snapshot.baseline.json");
  });
});
