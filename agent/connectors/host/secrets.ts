/**
 * A connector's secrets under the integration key (#596).
 *
 * Exports, the core's own: `sealConnectorSecret`, `openConnectorSecret` — bound to the connector's name;
 * `integrationKey` — the key itself, for a connector that keeps its existing format; `SealedSecret`.
 */
export { integrationKey, openConnectorSecret, type SealedSecret, sealConnectorSecret } from "../../lib/integration-secrets.js";
