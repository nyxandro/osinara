/**
 * Live PostgreSQL authorization for Google Workspace profile operations.
 *
 * Exports:
 * - `GoogleWorkspaceActor`: trusted workspace identity required by repository checks.
 * - `assertGoogleWorkspaceAccess`: validates current personal/family access and management role.
 */
import type { PoolClient } from "pg";

import { AppError } from "../../connectors/host/tools.js";
import { workspaceGrant } from "../../connectors/host/access.js";
import type { GoogleIntegrationAuthorization } from "./google-integration-contract.js";

export type GoogleWorkspaceActor = Pick<
  GoogleIntegrationAuthorization,
  "familyId" | "scope" | "userId" | "workspaceId"
>;

export async function assertGoogleWorkspaceAccess(
  client: PoolClient,
  auth: GoogleWorkspaceActor,
  management: boolean,
): Promise<void> {
  // Membership and workspace ownership are read live in the same DB boundary as the operation.
  const grant = await workspaceGrant(client, {
    familyId: auth.familyId,
    userId: auth.userId,
    workspaceId: auth.workspaceId,
  });
  if (grant === null || grant.scope !== auth.scope) {
    throw new AppError(
      "AGENT_GOOGLE_WORKSPACE_ACCESS_DENIED",
      "У вас нет доступа к этому профилю Google Workspace",
    );
  }
  if (management && grant.scope === "family" && grant.familyRole !== "owner") {
    throw new AppError(
      "AGENT_OWNER_REQUIRED",
      "Подключать и отключать общий Google Workspace может только владелец семьи",
    );
  }
}
