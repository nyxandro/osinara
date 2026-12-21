/**
 * Saving a file a letter carries into the chat's folder, past the model (#618).
 *
 * Constructs covered:
 * - Gmail's base64url data becomes the file's exact bytes in the named folder; the model gets the path and the size,
 *   never the data.
 * - The command must come with a place to save to, and only this command takes one; the place is a new file of a
 *   folder the chat may use.
 * - A file larger than the runner keeps and an answer without data are refused with codes the model corrects from.
 */
import { describe, expect, it, vi } from "vitest";

import { AppError } from "../../host/tools.js";
import { createGmailAttachmentSaver, gmailAttachmentSaveRefusal } from "./gmail-attachment-save.js";

const GET = ["gmail", "users", "messages", "attachments", "get", "--params", '{"userId":"me","messageId":"m1","id":"a1"}'];
// Bytes whose base64 has "+" and "/": base64url writes them as "-" and "_" and drops the "=".
const BYTES = Buffer.from([0xfb, 0xff, 0xfe, 0x00, 0x41]);
const DATA = BYTES.toString("base64").replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");

function saver(stdout = JSON.stringify({ data: DATA, size: BYTES.byteLength })) {
  const execute = vi.fn(async () => ({ completed: true, kind: "read", profileRef: "p", scope: "personal", stderr: "", stdout }));
  const save = vi.fn(async (_ctx: unknown, _scope: string, path: string, bytes: Uint8Array) => ({ byteSize: bytes.byteLength, path }));
  const run = createGmailAttachmentSaver({
    execute,
    save,
    workspaces: async () => [{ mountPoint: "personal" as const }, { mountPoint: "family" as const }],
  });
  return { execute, run: (saveTo: string) => run(GET, saveTo, {} as never), save };
}

describe("gmail attachment save", () => {
  it("writes the exact bytes into the chat's folder and returns no data", async () => {
    const { execute, run, save } = saver();

    const result = await run("/workspace/personal/inbox/Заявление.pdf");

    expect(result).toEqual({ bytes: 5, completed: true, savedTo: "/workspace/personal/inbox/Заявление.pdf" });
    expect(execute).toHaveBeenCalledWith({ argv: GET, rawOutput: true }, expect.anything());
    const [, scope, path, bytes, mediaType] = save.mock.calls[0] as unknown as [unknown, string, string, Uint8Array, string];
    expect({ mediaType, path, scope }).toEqual({ mediaType: "application/octet-stream", path: "inbox/Заявление.pdf", scope: "personal" });
    expect(Buffer.from(bytes).equals(BYTES)).toBe(true);
  });

  it.each([
    ["outside the chat's folders", "/tmp/a.pdf"],
    ["a folder the chat has no access to", "/workspace/group/a.pdf"],
    ["a path that climbs out", "/workspace/personal/../family/a.pdf"],
  ])("refuses a place %s", async (_name, saveTo) => {
    const { execute, run } = saver();

    await expect(run(saveTo)).rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SAVE_TO_INVALID" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("names a file already there", async () => {
    const { run, save } = saver();
    save.mockRejectedValueOnce(new AppError("AGENT_WORKSPACE_FILE_EXISTS", "Файл с таким именем уже есть"));

    await expect(run("/workspace/personal/a.pdf")).rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_SAVE_TO_EXISTS" });
  });

  it("names a file larger than the runner keeps", async () => {
    const { execute, run } = saver();
    execute.mockRejectedValueOnce(new AppError("AGENT_GOOGLE_WORKSPACE_OUTPUT_TOO_LARGE", "Результат слишком велик"));

    await expect(run("/workspace/personal/a.pdf")).rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_TOO_LARGE_TO_SAVE" });
  });

  it("refuses an answer without the file's data", async () => {
    const { run, save } = saver(JSON.stringify({ size: 3 }));

    await expect(run("/workspace/personal/a.pdf")).rejects.toMatchObject({ code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_INVALID" });
    expect(save).not.toHaveBeenCalled();
  });
});

describe("gmailAttachmentSaveRefusal", () => {
  it("requires a place to save to for an attachment, and takes one for no other command", () => {
    expect(gmailAttachmentSaveRefusal(GET, undefined)?.code).toBe("AGENT_GOOGLE_WORKSPACE_SAVE_TO_REQUIRED");
    expect(gmailAttachmentSaveRefusal(["gmail", "+triage"], "/workspace/personal/a.pdf")?.code).toBe("AGENT_GOOGLE_WORKSPACE_SAVE_TO_INVALID");
    expect(gmailAttachmentSaveRefusal(GET, "/workspace/personal/a.pdf")).toBeNull();
    expect(gmailAttachmentSaveRefusal(["gmail", "+triage"], undefined)).toBeNull();
  });
});
