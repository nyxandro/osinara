/**
 * Live checks of who may act on what (#596).
 *
 * Exports, the core's own: `workspaceGrant`, `familyRole`, `lockWorkspace`, `workspaceActors`,
 * `existingWorkspaceId`, `activeGroup`, `familyGroup`, `FamilyGroup`, `recordAuditEvent`, `WorkspaceActor`,
 * `PersonOrFamilyScope`, `FamilyRole`. Each answers a fact; what to refuse and with which words is the connector's.
 */
export type { FamilyRole } from "../../lib/family-access.js";
export {
  activeGroup,
  existingWorkspaceId,
  type FamilyGroup,
  familyGroup,
  familyRole,
  lockWorkspace,
  type PersonOrFamilyScope,
  recordAuditEvent,
  workspaceActors,
  type WorkspaceActor,
  workspaceGrant,
} from "../../lib/live-access-checks.js";
