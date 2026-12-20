/**
 * The caller's workspace files (#596).
 *
 * Exports:
 * - `callerWorkspaces`: the workspaces the current chat may use, by mount point — personal and family in a
 *   private chat, family in a family group, the group's own in an external group.
 * - `readCallerFile`: one file's bytes and metadata, authorized for the current chat.
 * - `listCallerFolder`: the regular files under one folder, authorized for the current chat.
 * - `removeCallerFiles`: deletes files of one workspace the current chat may use; every path is checked before
 *   the first deletion, and each deletion is recorded under the call, so a replay of the call deletes nothing twice.
 * - `saveCallerFile`: writes a new file of a workspace the current chat may use (#618). It never replaces a file
 *   already there (`AGENT_WORKSPACE_FILE_EXISTS`), and the write is recorded under the call, so a replay of the call
 *   finds its own earlier save instead of writing again.
 * - `validateWorkspacePath`: a relative path inside a workspace, or the core's refusal.
 * - `WorkspaceScope`, `WorkspaceBinaryFile`, `WorkspaceStoredFile`.
 *
 * Every function authorizes from the verified session and confines the path to the workspace: absolute
 * paths, `..` and symbolic links are refused by the core's storage.
 */
import type { SessionContext } from "../../runtime/context.js";

import { AppError, isAppError } from "../../lib/app-error.js";
import { workspaceBinaryRepository, type WorkspaceBinaryFile } from "../../lib/workspaces/workspace-binary-repository.js";
import type { WorkspaceFileRecord } from "../../lib/workspaces/workspace-file-record.js";
import { requireWorkspaceAuthorization } from "../../lib/workspaces/workspace-context.js";
import type { WorkspaceScope } from "../../lib/workspaces/workspace-file-record.js";
import { validateWorkspacePath } from "../../lib/workspaces/workspace-path.js";
import { WORKSPACES_ROOT, workspaceRepository } from "../../lib/workspaces/workspace-repository.js";
import { listWorkspaceStoredFilesUnder, type WorkspaceStoredFile } from "../../lib/workspaces/workspace-storage.js";

export { validateWorkspacePath };
export type { WorkspaceBinaryFile, WorkspaceScope, WorkspaceStoredFile };

type AuthCarrier = { readonly session: Pick<SessionContext["session"], "auth"> };

export async function callerWorkspaces(ctx: AuthCarrier): Promise<ReadonlyArray<{ mountPoint: WorkspaceScope; workspaceId: string }>> {
  return await workspaceRepository.mounts(requireWorkspaceAuthorization(ctx));
}

export async function readCallerFile(ctx: AuthCarrier, scope: WorkspaceScope, path: string): Promise<WorkspaceBinaryFile> {
  return await workspaceBinaryRepository.readBinary(requireWorkspaceAuthorization(ctx), scope, path);
}

export async function listCallerFolder(ctx: AuthCarrier, scope: WorkspaceScope, path: string): Promise<WorkspaceStoredFile[]> {
  const workspaceId = await workspaceBinaryRepository.workspaceId(requireWorkspaceAuthorization(ctx), scope);
  return await listWorkspaceStoredFilesUnder(WORKSPACES_ROOT, workspaceId, path);
}

/** Deletes `paths` from the workspace mounted at `scope`; returns the paths that existed and are gone now. */
export async function removeCallerFiles(
  ctx: AuthCarrier & { readonly callId: string; readonly session: Pick<SessionContext["session"], "id"> },
  scope: WorkspaceScope,
  paths: readonly string[],
): Promise<string[]> {
  const authorization = requireWorkspaceAuthorization(ctx);
  const safePaths = paths.map((path) => validateWorkspacePath(path));
  const removed: string[] = [];
  for (const path of safePaths) {
    const { deleted } = await workspaceRepository.deleteFile(authorization, scope, path, `${ctx.session.id}:${ctx.callId}:${path}`);
    if (deleted) removed.push(path);
  }
  return removed;
}

export async function saveCallerFile(
  ctx: AuthCarrier & { readonly callId: string; readonly session: Pick<SessionContext["session"], "id"> },
  scope: WorkspaceScope,
  path: string,
  bytes: Uint8Array,
  mediaType: string,
): Promise<WorkspaceFileRecord> {
  const safePath = validateWorkspacePath(path);
  const authorization = requireWorkspaceAuthorization(ctx);
  const operationKey = `${ctx.session.id}:${ctx.callId}:${safePath}`;
  const earlier = await workspaceBinaryRepository.findBinaryWrite(authorization, scope, operationKey);
  if (earlier !== null) return earlier;
  try {
    await workspaceBinaryRepository.statBinary(authorization, scope, safePath);
  } catch (error) {
    if (!isAppError(error) || error.code !== "AGENT_WORKSPACE_FILE_NOT_FOUND") throw error;
    return await workspaceBinaryRepository.writeBinary(authorization, { bytes, mediaType, operationKey, path: safePath, scope });
  }
  throw new AppError("AGENT_WORKSPACE_FILE_EXISTS", "Файл с таким именем уже есть в рабочей папке");
}
