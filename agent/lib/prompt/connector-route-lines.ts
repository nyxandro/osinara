/**
 * The connectors' lines of the model's "Where to go" block (#596), and of an external group's connected services.
 *
 * Export:
 * - `connectorRouteLines`: the lines one reader gets, loaded connectors first.
 *
 * A connector that failed to load gets, for the readers it declared a line for, a line naming it as
 * unavailable, so the model says so plainly instead of claiming there is no such service; a reader it never
 * had a line for learns nothing of it.
 */
import type { ConnectorPromptReader } from "../../connectors/host/contract.js";
import { FAILED_CONNECTORS, LOADED_CONNECTORS } from "../../connectors/loaded-connectors.js";

function unavailableLine(title: string): string {
  return `- ${title}: temporarily unavailable because of a failure on the server. Say so plainly and promise nothing about it.`;
}

export function connectorRouteLines(reader: ConnectorPromptReader): string[] {
  const loaded = new Set(LOADED_CONNECTORS.map(({ declaration }) => declaration.name));
  // A connector listed twice is loaded once and failed once: it works, so it is not named as unavailable.
  const failed = FAILED_CONNECTORS.filter(({ declaration }) => !loaded.has(declaration.name));
  return [
    ...LOADED_CONNECTORS.flatMap(({ declaration }) => declaration.promptLines[reader] ?? []),
    ...failed.filter(({ declaration }) => declaration.promptLines[reader] !== undefined)
      .map(({ declaration }) => unavailableLine(declaration.title)),
  ];
}
