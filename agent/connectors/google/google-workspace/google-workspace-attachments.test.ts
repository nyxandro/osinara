/**
 * Files a Gmail letter attaches, prepared outside the credentialed container (#618).
 *
 * Constructs covered:
 * - A file of the chat's folder is read by the application and handed to the runner as a copy; the command names
 *   the copy instead, in the same place and form of its argument. Two files of one name stay apart.
 * - A folder the chat has no access to, a missing file and more than 25 MB together are refused with codes the model
 *   corrects from, before anything is sent.
 * - A command that attaches nothing is passed on untouched, without reading a file.
 */
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../host/tools.js";
import { createGoogleWorkspaceAttachmentStager } from "./google-workspace-attachments.js";

const SEND = ["gmail", "+send", "--to", "shop@example.com", "--subject", "Возврат", "--body", "Акт во вложении"];

function stager(files: Record<string, string | Buffer>, mounts: readonly ("family" | "group" | "personal")[] = ["personal", "family"]) {
  const read = vi.fn(async (_ctx: unknown, scope: string, path: string) => {
    const content = files[`${scope}/${path}`];
    if (content === undefined) throw new AppError("AGENT_WORKSPACE_FILE_NOT_FOUND", "Файл не найден в выбранном workspace");
    return { bytes: Buffer.isBuffer(content) ? content : Buffer.from(content) };
  });
  const stage = createGoogleWorkspaceAttachmentStager({
    read,
    workspaces: async () => mounts.map((mountPoint) => ({ mountPoint, workspaceId: `${mountPoint}-workspace` })),
  });
  return { read, stage: (argv: readonly string[]) => stage(argv, {} as never) };
}

describe("google workspace attachments", () => {
  it("hands the runner copies of the chat's files and names the copies in the command", async () => {
    const { stage } = stager({ "family/фото 1.jpg": "фото", "personal/docs/акт.docx": "акт" });

    const staged = await stage([...SEND, "-a", "/workspace/personal/docs/акт.docx", "--attach=/workspace/family/фото 1.jpg"]);

    expect(staged.argv).toEqual([...SEND, "-a", "/attachments/1/акт.docx", "--attach=/attachments/2/фото 1.jpg"]);
    expect(staged.attachments).toEqual([
      { contentBase64: Buffer.from("акт").toString("base64"), name: "акт.docx" },
      { contentBase64: Buffer.from("фото").toString("base64"), name: "фото 1.jpg" },
    ]);
  });

  it("keeps two files of one name apart", async () => {
    const { stage } = stager({ "family/акт.pdf": "семья", "personal/акт.pdf": "личный" });

    const staged = await stage([...SEND, "-a", "/workspace/personal/акт.pdf", "-a", "/workspace/family/акт.pdf"]);

    expect(staged.argv.slice(-4)).toEqual(["-a", "/attachments/1/акт.pdf", "-a", "/attachments/2/акт.pdf"]);
  });

  it("passes a command that attaches nothing on untouched", async () => {
    const { read, stage } = stager({});

    expect(await stage(SEND)).toEqual({ argv: SEND, attachments: [] });
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses a folder the chat has no access to", async () => {
    const { stage } = stager({ "group/a.pdf": "a" });

    await expect(stage([...SEND, "-a", "/workspace/group/a.pdf"]))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_PATH_INVALID" });
  });

  it("refuses a staged copy named by the model instead of a file of the folder", async () => {
    const { stage } = stager({});

    await expect(stage([...SEND, "-a", "/attachments/1/a.pdf"]))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_PATH_INVALID" });
  });

  it("names a missing file", async () => {
    const { stage } = stager({});

    await expect(stage([...SEND, "-a", "/workspace/personal/нет.pdf"]))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_NOT_FOUND" });
  });

  it("refuses more than 25 MB together, before the letter is sent", async () => {
    const big = Buffer.alloc(13 * 1024 * 1024);
    const { stage } = stager({ "personal/a.bin": big, "personal/b.bin": big });

    await expect(stage([...SEND, "-a", "/workspace/personal/a.bin", "-a", "/workspace/personal/b.bin"]))
      .rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENTS_TOO_LARGE" });
  });
});
