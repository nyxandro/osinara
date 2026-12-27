/**
 * The agent's own avatar as a file of the chat's folder, for the agent to draw itself from (#651).
 *
 * Exports:
 * - `OWN_AVATAR_PATH`: its path inside the scope. The name says whose it is, so that a portrait the agent makes does not
 *   take it by chance: every look writes the file anew.
 * - `createOwnAvatarSaver`: writes the file through the given workspace writer.
 */
import { randomUUID } from "node:crypto";

import type { WorkspaceAuthorization, WorkspaceScope } from "../workspaces/workspace-repository.js";

export const OWN_AVATAR_PATH = "avatars/my-telegram-avatar.jpg";

export interface OwnAvatarFile {
  readonly bytes: Uint8Array;
  readonly mediaType: string;
  readonly scope: WorkspaceScope;
}

type WriteBinary = (auth: WorkspaceAuthorization, input: OwnAvatarFile & { operationKey: string; path: string }) => Promise<unknown>;

export function createOwnAvatarSaver(write: WriteBinary) {
  return async (auth: WorkspaceAuthorization, file: OwnAvatarFile): Promise<void> => {
    // A key of its own for every look: a repeated one would return the former record without writing the file.
    await write(auth, { ...file, operationKey: `own-avatar:${randomUUID()}`, path: OWN_AVATAR_PATH });
  };
}
