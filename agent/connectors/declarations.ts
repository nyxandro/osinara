/**
 * The installed connectors' declarations (#596): data the core reads without running any connector's code.
 *
 * Export:
 * - `CONNECTOR_DECLARATIONS`: every installed connector's declaration, whether it loads or fails.
 *
 * The loader is not behind this module, so code that must not wait for the connectors to load — the
 * settlement of a confirmation, for one — reads their declarations here.
 */
import type { ConnectorDeclaration } from "./host/contract.js";
import { INSTALLED_CONNECTORS } from "./installed.js";

export const CONNECTOR_DECLARATIONS: readonly ConnectorDeclaration[] = INSTALLED_CONNECTORS.map((connector) => connector.declaration);
