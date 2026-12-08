/**
 * Where a connector's tools show in the core's surfaces (#596).
 *
 * Exports:
 * - `ConnectorToolSlots`, `connectorToolSlots`: the connectors' static tools sorted into the core's surfaces —
 *   per trusted surface, those a scheduled run must not get, what a delegated child sees, the declared names
 *   of tools shown only with a live link.
 * - `readingView`: a connector's tool cut to its reading actions.
 * - `assertNoCoreToolNameConflict`: refuses a connector tool named like a core tool.
 * - `CONNECTOR_TOOL_SLOTS`: the slots of the connectors loaded at start.
 *
 * Zones: `owner` is the owner's private chat; `member` every family member's private chat and the owner's
 * (a guest's is a member's, less what the owner turned off); `family_group` a family group. An external group
 * gets a connector's tools only with a live link, through `connector-dynamic-tools.ts`. The order within a
 * surface is the core's, then the connectors in the installed list's order, each in its declaration order.
 *
 * A name taken by both a connector and the core is a defect of the build, not a state to recover from: the
 * surfaces throw at start, so the tests of the surfaces and of the start keep such a build from a release.
 */
import type { ToolDefinition } from "../../runtime/tool.js";

import type { ConnectorTool, DynamicConnectorTool } from "../../connectors/host/contract.js";
import { LOADED_CONNECTORS, type LoadedConnector } from "../../connectors/loaded-connectors.js";
import { AppError } from "../app-error.js";
import { wrapModelFacingTool } from "../model-facing-tool.js";
import { actionView } from "./action-view.js";

type AnyToolDefinition = ToolDefinition<any, any>;
type ToolMap = Readonly<Record<string, AnyToolDefinition>>;

export type TrustedSurfaceKey = "family" | "owner" | "private";

export interface ConnectorToolSlots {
  /** Raw definitions per trusted surface; the surfaces wrap them like their own. */
  readonly tools: Readonly<Record<TrustedSurfaceKey, ToolMap>>;
  readonly notForScenarios: ReadonlySet<string>;
  /** Tools a delegated child holds in full. */
  readonly childFull: ReadonlySet<string>;
  /** Reading views a delegated child holds, wrapped, per trusted surface. */
  readonly childViews: Readonly<Record<TrustedSurfaceKey, ToolMap>>;
  /** Reading views a private question holds, raw, by name. */
  readonly privateQuestionViews: ToolMap;
  readonly dynamicNames: readonly string[];
}

const ZONE_SURFACES: Readonly<Record<ConnectorTool["zones"] extends ReadonlySet<infer Zone> ? Zone : never, readonly TrustedSurfaceKey[]>> = {
  family_group: ["family"],
  member: ["private", "owner"],
  owner: ["owner"],
};

export function readingView(tool: ConnectorTool | DynamicConnectorTool): AnyToolDefinition {
  return actionView({
    actions: tool.readActions!,
    definition: tool.definition,
    presentation: tool.readView!,
    toolName: tool.name,
  });
}

export function connectorToolSlots(connectors: readonly LoadedConnector[]): ConnectorToolSlots {
  const tools: Record<TrustedSurfaceKey, Record<string, AnyToolDefinition>> = { family: {}, owner: {}, private: {} };
  const childViews: Record<TrustedSurfaceKey, Record<string, AnyToolDefinition>> = { family: {}, owner: {}, private: {} };
  const privateQuestionViews: Record<string, AnyToolDefinition> = {};
  const notForScenarios = new Set<string>();
  const childFull = new Set<string>();
  const dynamicNames: string[] = [];
  for (const { runtime } of connectors) {
    for (const tool of runtime.tools ?? []) {
      const surfaces = [...tool.zones].flatMap((zone) => ZONE_SURFACES[zone]);
      for (const surface of surfaces) {
        tools[surface][tool.name] = tool.definition;
        if (tool.child === "read") childViews[surface][tool.name] = wrapModelFacingTool(tool.name, readingView(tool));
      }
      if (!tool.scenario) notForScenarios.add(tool.name);
      if (tool.child === "full") childFull.add(tool.name);
      if (tool.privateQuestion === "read") privateQuestionViews[tool.name] = readingView(tool);
    }
    dynamicNames.push(...(runtime.dynamicTools?.names ?? []));
  }
  return { childFull, childViews, dynamicNames, notForScenarios, privateQuestionViews, tools };
}

export function assertNoCoreToolNameConflict(coreNames: Iterable<string>, slots: ConnectorToolSlots): void {
  const connectorNames = new Set([...Object.values(slots.tools).flatMap((surface) => Object.keys(surface)), ...slots.dynamicNames]);
  const taken = [...new Set(coreNames)].filter((name) => connectorNames.has(name)).sort();
  if (taken.length > 0) {
    throw new AppError(
      "AGENT_CONNECTOR_CORE_NAME_CONFLICT",
      `Подключение назвало инструмент так же, как ядро: ${taken.join(", ")}. Переименуйте инструмент подключения`,
    );
  }
}

export const CONNECTOR_TOOL_SLOTS = connectorToolSlots(LOADED_CONNECTORS);
