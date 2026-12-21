/**
 * A read of a workspace file stays inside the workspace even when a folder on its path is swapped for a link (#618).
 *
 * Constructs covered:
 * - The path is checked segment by segment and then opened; code in the sandbox shares the volume and can turn a
 *   checked folder into a link in between. The opened file's real location decides: a file outside the workspace is
 *   refused, so a letter or a chat never gets the application's own files.
 * - A file read the ordinary way still reads.
 */
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// The race is replayed deterministically: the check sees a plain folder where a link already stands.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    lstat: vi.fn(async (path: string) => {
      if (path.endsWith("/swapped")) {
        return { isDirectory: (): boolean => true, isFile: (): boolean => false, isSymbolicLink: (): boolean => false };
      }
      return await actual.lstat(path);
    }),
  };
});

const { readWorkspaceFile, workspaceDirectory } = await import("./workspace-storage.js");

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { force: true, recursive: true })));
});

describe("workspace file read under a swapped folder", () => {
  it("refuses a file the opened path reaches outside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "osinara-storage-race-"));
    roots.push(root);
    const outside = join(root, "outside");
    await mkdir(outside, { recursive: true });
    await writeFile(join(outside, "secrets.env"), "TOKEN=live");
    const directory = workspaceDirectory(root, WORKSPACE_ID);
    await mkdir(directory, { recursive: true });
    await symlink(outside, join(directory, "swapped"));

    await expect(readWorkspaceFile(root, WORKSPACE_ID, "swapped/secrets.env"))
      .rejects.toThrowError(/AGENT_WORKSPACE_SYMLINK_FORBIDDEN/u);
  });

  it("still reads a file inside the workspace", async () => {
    const root = await mkdtemp(join(tmpdir(), "osinara-storage-race-"));
    roots.push(root);
    const directory = workspaceDirectory(root, WORKSPACE_ID);
    await mkdir(join(directory, "docs"), { recursive: true });
    await writeFile(join(directory, "docs", "act.txt"), "акт");

    await expect(readWorkspaceFile(root, WORKSPACE_ID, "docs/act.txt")).resolves.toEqual(Buffer.from("акт"));
  });
});
