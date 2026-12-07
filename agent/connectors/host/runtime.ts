/**
 * What a connector's addresses run under (#596).
 *
 * Export, the core's own: `RuntimeRoute`. A minute task is the contract's `ConnectorSchedule`: the core
 * itself runs it under the release's gate and reports its heartbeat.
 */
export type { RuntimeRoute } from "../../runtime/server.js";
