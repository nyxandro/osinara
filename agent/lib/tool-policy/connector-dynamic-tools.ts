/**
 * A connector's tools shown only with a live link, resolved before every model step (#596).
 *
 * Exports:
 * - `ConnectorToolView`: what the turn holds of a tool — all of it (`root`), what a delegated child may
 *   (`child`), or what a private question may (`privateQuestion`).
 * - `connectorDynamicTools`: the tools each loaded connector gives the verified caller now, wrapped like the
 *   core's own.
 *
 * Each connector checks its link live (for example, whether this group is linked to a portal). A failed check
 * leaves that connector without tools for the step and is logged; the turn goes on with everything else. So does
 * a caller the database could not confirm (whether the chat is a guest's), as with the core's guest check. A
 * name the connector did not declare up front is dropped and logged: declared names are what the start-up
 * checks compared with the core's. A scheduled run, and a child it delegated to, gets a tool only when the
 * connector allows it there, as with the static tools; an external group's scheduled run re-checks its run,
 * author and group before every call.
 */
import type { DynamicResolveContext } from "../../runtime/context.js";
import type { ToolDefinition } from "../../runtime/tool.js";

import { type DynamicConnectorTool, missingReadingView } from "../../connectors/host/contract.js";
import { LOADED_CONNECTORS, type LoadedConnector } from "../../connectors/loaded-connectors.js";
import { isScheduledSession } from "../agent-schedules/scheduled-session.js";
import { callerFromAuth, type ConnectorCaller } from "../connector-caller.js";
import { errorCauseFields } from "../error-cause.js";
import { wrapModelFacingTool } from "../model-facing-tool.js";
import { resolvePresence } from "../turn-presence.js";
import { readingView } from "./connector-tool-surface.js";
import { scheduledExternalTool } from "./scheduled-external-tool.js";

type AnyToolDefinition = ToolDefinition<any, any>;
type ToolMap = Readonly<Record<string, AnyToolDefinition>>;

export type ConnectorToolView = "child" | "privateQuestion" | "root";

function viewed(tool: DynamicConnectorTool, view: ConnectorToolView): AnyToolDefinition | null {
  if (view === "root") return tool.definition;
  const access = view === "child" ? tool.child : tool.privateQuestion;
  if (access === "full") return tool.definition;
  return access === "read" ? readingView(tool) : null;
}

async function toolsOf(connector: LoadedConnector, caller: ConnectorCaller): Promise<readonly DynamicConnectorTool[]> {
  const name = connector.declaration.name;
  try {
    return await connector.runtime.dynamicTools!.build(caller);
  } catch (error) {
    console.error(JSON.stringify({ code: "AGENT_CONNECTOR_TOOLS_FAILED", connector: name, ...errorCauseFields(error) }));
    return [];
  }
}

function admitted(connector: string, declared: ReadonlySet<string>, tool: DynamicConnectorTool): boolean {
  if (!declared.has(tool.name)) {
    console.error(JSON.stringify({ code: "AGENT_CONNECTOR_TOOL_UNDECLARED", connector, tool: tool.name }));
    return false;
  }
  if (missingReadingView(tool)) {
    console.error(JSON.stringify({ code: "AGENT_CONNECTOR_TOOL_INVALID", connector, tool: tool.name }));
    return false;
  }
  return true;
}

export async function connectorDynamicTools(
  ctx: Pick<DynamicResolveContext, "channel" | "session">,
  view: ConnectorToolView,
  connectors: readonly LoadedConnector[] = LOADED_CONNECTORS,
): Promise<ToolMap> {
  const linked = connectors.filter((connector) => connector.runtime.dynamicTools !== undefined);
  if (linked.length === 0) return {};
  let caller: ConnectorCaller;
  try {
    // The caller's surface was resolved from the same verified auth, so its trust zone is proven here.
    caller = await callerFromAuth(ctx.session.auth, resolvePresence(ctx));
  } catch (error) {
    // Without the caller's role nothing proves what a connector may show: no connector tools this step.
    for (const connector of linked) {
      console.error(JSON.stringify({ code: "AGENT_CONNECTOR_TOOLS_FAILED", connector: connector.declaration.name, ...errorCauseFields(error) }));
    }
    return {};
  }
  // The core's rule for its scheduled surfaces: a scheduled run and the children it delegated to. A wake-up
  // keeps the live chat's tools and acts as a live turn (#618); a connector decides by `caller.presence` itself.
  const scenario = isScheduledSession(ctx);
  // As in the core's external surface: an isolated run re-checks its run, author and group before each call.
  const externalScenario = caller.zone === "external" && isScheduledSession(ctx);
  const surface: Record<string, AnyToolDefinition> = {};
  for (const connector of linked) {
    const declared = new Set(connector.runtime.dynamicTools!.names);
    for (const tool of await toolsOf(connector, caller)) {
      if (!admitted(connector.declaration.name, declared, tool)) continue;
      if (scenario && !tool.scenario) continue;
      const definition = viewed(tool, view);
      if (definition === null) continue;
      surface[tool.name] = wrapModelFacingTool(tool.name, externalScenario ? scheduledExternalTool(definition) : definition);
    }
  }
  return surface;
}
