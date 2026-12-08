/**
 * Complete model-facing tool surface contract test.
 *
 * Constructs covered:
 * - Private, family, external, scheduled-external, subagent, and memory-review surfaces.
 * - The shared call contract is stated once in the permanent core, not on every descriptor.
 * - Every emitted tool still carries its own purpose and stays inside the compact size budget.
 * - External path overrides retain the narrower group-relative contract.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { asSchema } from "ai";
import { describe, expect, it, vi } from "vitest";

// These cases exercise image inspection, so they state a vision model rather than inheriting the
// checked-in provider config.
vi.mock("./model-vision-availability.js", () => ({
  MODEL_VISION_AVAILABLE: true,
}));

import { bash, glob, grep, loadSkill, readFile, todo, writeFile } from "../runtime/tools/defaults.js";
import { agentTool } from "../runtime/tools/delegate.js";

import { buildMemoryReviewToolSurface } from "./memory-review/memory-review-tool-surface.js";
import { EXTERNAL_GROUP_TOOL_NAMES } from "./tool-policy/group-tool-catalog.js";
import {
  buildModeToolSurface,
  buildSubagentToolSurface,
} from "./tool-policy/mode-tool-surface.js";

// The generic contract used to be appended to every descriptor. It now lives once here, so the
// surfaces stay small while the rules the model needs are still guaranteed to reach it.
const REQUIRED_CORE_RULES = [
  "only when its purpose directly matches the current task",
  "Pass only the fields of this tool's schema",
  "only on a successful tool result",
  "sideEffectStatus",
] as const;
// Raised from 25 000 for `manage_skill` (family skills), whose procedure lives in the owner's
// private-chat instructions so that its own description stays short; then to 26 000 when the
// descriptions moved to English, which takes about 3% more characters for the same text while the
// production model counts about 5% fewer tokens for the private chat's whole tool set (17 084 → 16 239);
// then to 26 700 for `manage_network_access` (owner-approved sandbox access to IP addresses), which
// left 83 characters of headroom and needs 680; then to 27 000 for reply buttons, which a reminder's
// `content` may carry as markup, whose rules live in the trusted-zone instructions.
const TOTAL_DESCRIPTION_MAX_CHARACTERS = 27_000;
// The runtime's built-ins are in every prompt anyway; the budget is the application's own.
const NATIVE_DESCRIPTIONS = new Set([agentTool, bash, glob, grep, loadSkill, readFile, todo, writeFile].map((definition) => definition.description));

function surfaces() {
  const externalInput = {
    capabilities: new Set(EXTERNAL_GROUP_TOOL_NAMES),
    environment: "external" as const,
    includeApplicationCore: true,
    scheduledHistory: false,
  };
  return {
    external: buildModeToolSurface(externalInput),
    family: buildModeToolSurface({ environment: "family" }),
    memoryReview: buildMemoryReviewToolSurface("family"),
    private: buildModeToolSurface({ environment: "private", owner: true }),
    scheduledExternal: buildModeToolSurface({
      ...externalInput,
      scheduledHistory: true,
      scheduledRun: true,
    }),
    subagent: buildSubagentToolSurface(externalInput),
  };
}

describe("model-facing tool contracts", () => {
  it("walks every emitted mode surface and requires a complete compact descriptor", () => {
    for (const [surfaceName, surface] of Object.entries(surfaces())) {
      expect(Object.keys(surface).length, `${surfaceName} must emit tools`).toBeGreaterThan(0);
      // A framework built-in re-emitted unchanged was already in the prompt before it was emitted.
      const totalDescriptionCharacters = Object.values(surface)
        .filter((definition) => !NATIVE_DESCRIPTIONS.has(definition.description))
        .reduce((total, definition) => total + definition.description.length, 0);
      expect(totalDescriptionCharacters, `${surfaceName} total prompt size`)
        .toBeLessThanOrEqual(TOTAL_DESCRIPTION_MAX_CHARACTERS);
      for (const [toolName, definition] of Object.entries(surface)) {
        expect(definition.inputSchema, `${surfaceName}.${toolName} input schema`).toBeDefined();
        expect(typeof definition.execute, `${surfaceName}.${toolName} executor`).toBe("function");
        expect(definition.description.length, `${surfaceName}.${toolName} prompt size`)
          .toBeLessThan(4_000);
        expect(definition.description.trim(), `${surfaceName}.${toolName} states its purpose`)
          .not.toBe("");
      }
    }
  });

  // The model hub types a call's values only by the top-level properties: under a top-level union every value
  // arrives as text, and a boolean or a number field can never be filled.
  it("gives every emitted tool one flat object of typed fields", async () => {
    for (const [surfaceName, surface] of Object.entries(surfaces())) {
      for (const [toolName, definition] of Object.entries(surface)) {
        const schema = typeof definition.inputSchema === "object" && "~standard" in definition.inputSchema
          ? await asSchema(definition.inputSchema as Parameters<typeof asSchema>[0]).jsonSchema
          : definition.inputSchema;

        expect(schema, `${surfaceName}.${toolName}`).toMatchObject({ type: "object" });
        expect(Object.keys(schema as object), `${surfaceName}.${toolName}`).not.toEqual(
          expect.arrayContaining([expect.stringMatching(/^(?:oneOf|anyOf|allOf)$/u)]),
        );
      }
    }
  });

  it("states the shared tool call contract once in the permanent core", () => {
    const core = readFileSync(resolve("agent/instructions.md"), "utf8");

    for (const rule of REQUIRED_CORE_RULES) {
      expect(core, `permanent core missing ${rule}`).toContain(rule);
    }
  });

  it("keeps external image paths relative while native file paths stay absolute", () => {
    const external = surfaces().external;

    expect(external.inspect_workspace_image!.description).toContain("photos/image.png");
    expect(external.read_file!.description).toContain("/workspace/group");
  });
});
