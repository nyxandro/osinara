/**
 * The file of the agent's own avatar.
 *
 * Constructs covered:
 * - Every look writes the same path under a key of its own: the workspace writer answers a repeated key with the former
 *   record and leaves a deleted file missing.
 */
import { expect, it, vi } from "vitest";

import type { WorkspaceAuthorization } from "../workspaces/workspace-repository.js";
import { createOwnAvatarSaver, OWN_AVATAR_PATH } from "./own-avatar-file.js";

it("writes the picture anew at every look, over the former one", async () => {
  const write = vi.fn(async (_auth: WorkspaceAuthorization, _input: { operationKey: string; path: string }) => undefined);
  const save = createOwnAvatarSaver(write);
  const auth = { familyId: "family-1" } as WorkspaceAuthorization;
  const file = { bytes: new Uint8Array([1]), mediaType: "image/jpeg", scope: "personal" as const };

  await save(auth, file);
  await save(auth, file);

  const [first, second] = write.mock.calls.map(([, input]) => input);
  expect(first).toMatchObject({ ...file, path: OWN_AVATAR_PATH });
  expect(second!.path).toBe(first!.path);
  expect(second!.operationKey).not.toBe(first!.operationKey);
});
