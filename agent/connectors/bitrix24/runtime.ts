/**
 * The Bitrix24 connector's code as the core takes it (#597).
 *
 * Export:
 * - `load`: nothing yet: the tools, the webhook capture and the event polling come with their steps.
 */
import { defineConnectorRuntime, type ConnectorRuntime } from "../host/contract.js";

export function load(): ConnectorRuntime {
  return defineConnectorRuntime({});
}
