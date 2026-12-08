/**
 * Removal of the caller's files through the connector window (#597).
 *
 * Constructs covered:
 * - Every path is checked before the first deletion, so one bad path deletes nothing.
 * - Each deletion is recorded under the call and the path, so a replayed call deletes nothing twice.
 * - Only the files that existed are reported as removed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteFile = vi.hoisted(() => vi.fn());
vi.mock("../../lib/workspaces/workspace-repository.js", () => ({
  WORKSPACES_ROOT: "/workspaces",
  workspaceRepository: { deleteFile },
}));
vi.mock("../../lib/workspaces/workspace-context.js", () => ({
  requireWorkspaceAuthorization: vi.fn(() => ({ familyId: "family", kind: "group" })),
}));

const { removeCallerFiles } = await import("./files.js");

const CTX = { callId: "call-1", session: { auth: { current: null, initiator: null }, id: "session-1" } } as never;

beforeEach(() => {
  deleteFile.mockReset();
});

describe("removeCallerFiles", () => {
  it("refuses the whole list before deleting anything when one path leaves the workspace", async () => {
    await expect(removeCallerFiles(CTX, "group", ["archive/a.txt", "../family/secret.md"])).rejects.toThrow(/AGENT_WORKSPACE_PATH_INVALID/u);
    expect(deleteFile).not.toHaveBeenCalled();
  });

  it("deletes each file under a key of the call and the path, and reports only those that existed", async () => {
    deleteFile.mockResolvedValueOnce({ deleted: true }).mockResolvedValueOnce({ deleted: false });
    await expect(removeCallerFiles(CTX, "group", ["archive/a.txt", "archive/b.txt"])).resolves.toEqual(["archive/a.txt"]);
    expect(deleteFile.mock.calls.map((call) => [call[1], call[2], call[3]])).toEqual([
      ["group", "archive/a.txt", "session-1:call-1:archive/a.txt"],
      ["group", "archive/b.txt", "session-1:call-1:archive/b.txt"],
    ]);
  });
});
