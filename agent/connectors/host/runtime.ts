/**
 * What a connector's addresses and minute tasks run under (#596).
 *
 * Exports, the core's own: `withRuntimeAdmission` — work that a release waits for; `RuntimeRoute`,
 * `RuntimeSchedule`.
 */
export { withRuntimeAdmission } from "../../lib/runtime-maintenance.js";
export type { RuntimeRoute } from "../../runtime/server.js";
export type { RuntimeSchedule } from "../../runtime/scheduler.js";
