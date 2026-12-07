/**
 * A connector runtime whose module fails while it is evaluated (#596): the loader must catch it.
 */
import type { ConnectorRuntime } from "../host/contract.js";

const settings = (globalThis as { fixtureMissingSettings?: { mode: string } }).fixtureMissingSettings;
const mode = settings!.mode;

export function load(): ConnectorRuntime {
  return { promptLines: { guest: mode } };
}
