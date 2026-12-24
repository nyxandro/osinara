/**
 * Who asks, where, and whether a person is there (#596).
 *
 * Exports, the core's own: `connectorCaller`, `ConnectorCaller`, `ConnectorRole`, `TurnPresence`; `turnPresence`,
 * the same presence without the rest of the caller, read from the session alone with no database query;
 * `callerNames`, `CallerNames` — the author of the turn's message and the group's current title, for a signature;
 * `noteWakeupExternalChange` — the log line of a change a wake-up made without the person (#618);
 * `wakeupAssignment`, `WakeupAssignment` — the matter a wake-up carries, in the person's words (#637).
 */
export { type CallerNames, callerNames } from "../../lib/connector-caller-names.js";
export { type ConnectorCaller, type ConnectorRole, connectorCaller } from "../../lib/connector-caller.js";
export { type TurnPresence, turnPresence } from "../../lib/turn-presence.js";
export { type WakeupAssignment, wakeupAssignment } from "../../lib/wakeup-assignment.js";
export { noteWakeupExternalChange } from "../../lib/wakeup-external-change.js";
