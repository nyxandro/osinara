/**
 * The database for a connector's own tables (#596).
 *
 * Exports, the core's own: `connectorDatabase` (the shared pool), `withTransaction`, `withConnectorLock`,
 * `tryWithConnectorLock`, and the `pg` client types. A connector's SQL names only its declared tables;
 * the boundary test checks it.
 */
export type { Pool, PoolClient } from "pg";
export { database as connectorDatabase } from "../../lib/database.js";
export { tryWithConnectorLock, withConnectorLock, withTransaction } from "../../lib/connector-transactions.js";
