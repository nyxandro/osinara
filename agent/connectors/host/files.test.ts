/**
 * Removal and saving of the caller's files through the connector window (#597, #618).
 *
 * Constructs covered:
 * - Every path is checked before the first deletion, so one bad path deletes nothing.
 * - Each deletion is recorded under the call and the path, so a replayed call deletes nothing twice.
 * - Only the files that existed are reported as removed.
 * - A saved file never replaces one already there, and a replayed call finds its own earlier save instead of
 *   writing again or calling its own file a stranger's.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const deleteFile = vi.hoisted(() => vi.fn());
const binary = vi.hoisted(() => ({ findBinaryWrite: vi.fn(), statBinary: vi.fn(), writeBinary: vi.fn() }));
vi.mock("../../lib/workspaces/workspace-repository.js", () => ({
  WORKSPACES_ROOT: "/workspaces",
  workspaceRepository: { deleteFile },
}));
vi.mock("../../lib/workspaces/workspace-binary-repository.js", () => ({ workspaceBinaryRepository: binary }));
vi.mock("../../lib/workspaces/workspace-context.js", () => ({
  requireWorkspaceAuthorization: vi.fn(() => ({ familyId: "family", kind: "group" })),
}));

const { removeCallerFiles, saveCallerFile } = await import("./files.js");
const { AppError } = await import("../../lib/app-error.js");

const CTX = { callId: "call-1", session: { auth: { current: null, initiator: null }, id: "session-1" } } as never;

beforeEach(() => {
  deleteFile.mockReset();
  for (const mock of Object.values(binary)) mock.mockReset();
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

describe("saveCallerFile", () => {
  const BYTES = new Uint8Array([1, 2, 3]);
  const RECORD = { byteSize: 3, path: "inbox/blank.pdf" };

  it("writes a new file under a key of the call and the path", async () => {
    binary.findBinaryWrite.mockResolvedValue(null);
    binary.statBinary.mockRejectedValue(new AppError("AGENT_WORKSPACE_FILE_NOT_FOUND", "нет"));
    binary.writeBinary.mockResolvedValue(RECORD);

    await expect(saveCallerFile(CTX, "personal", "inbox/blank.pdf", BYTES, "application/pdf")).resolves.toEqual(RECORD);
    expect(binary.writeBinary.mock.calls[0]![1]).toEqual({
      bytes: BYTES, mediaType: "application/pdf", operationKey: "session-1:call-1:inbox/blank.pdf", path: "inbox/blank.pdf", scope: "personal",
    });
  });

  it("never replaces a file already there", async () => {
    binary.findBinaryWrite.mockResolvedValue(null);
    binary.statBinary.mockResolvedValue(RECORD);

    await expect(saveCallerFile(CTX, "personal", "inbox/blank.pdf", BYTES, "application/pdf"))
      .rejects.toMatchObject({ code: "AGENT_WORKSPACE_FILE_EXISTS" });
    expect(binary.writeBinary).not.toHaveBeenCalled();
  });

  it("returns its own earlier save when the call is replayed", async () => {
    binary.findBinaryWrite.mockResolvedValue(RECORD);

    await expect(saveCallerFile(CTX, "personal", "inbox/blank.pdf", BYTES, "application/pdf")).resolves.toEqual(RECORD);
    expect(binary.statBinary).not.toHaveBeenCalled();
    expect(binary.writeBinary).not.toHaveBeenCalled();
  });

  it("refuses a path that leaves the workspace before touching storage", async () => {
    await expect(saveCallerFile(CTX, "personal", "../family/x.pdf", BYTES, "application/pdf")).rejects.toThrow(/AGENT_WORKSPACE_PATH_INVALID/u);
    expect(binary.findBinaryWrite).not.toHaveBeenCalled();
  });
});
