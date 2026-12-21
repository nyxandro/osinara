/**
 * Saving a file a letter carries into the chat's folder, past the model (#618).
 *
 * Exports:
 * - `gmailAttachmentSaveRefusal`: an attachment is read only into a file (`saveTo`), and only that command takes one.
 * - `createGmailAttachmentSaver`: injectable saving; `saveGmailAttachment` is the production one.
 *
 * Gmail returns an attachment as JSON with its bytes in base64url, not as a file. Handed to the model, a form or a
 * scan would flood its context and could not become a file again. The application decodes it and writes a new file
 * of the chat's folder through the core's storage, which confines the path and records the write under the call, so
 * a replay of the call does not write twice. The model gets the path and the size.
 */
import { callerWorkspaces, saveCallerFile, type WorkspaceScope } from "../../host/files.js";
import { isAppError, ModelFacingError, type ToolContext } from "../../host/tools.js";
import { executeGoogleWorkspace } from "./google-workspace-executor.js";

const ATTACHMENT_GET = ["gmail", "users", "messages", "attachments", "get"] as const;
const SAVE_TO = /^\/workspace\/(personal|family|group)\/(.+)$/u;
const MEDIA_TYPE = "application/octet-stream";

type SaveContext = Pick<ToolContext, "callId" | "session">;

interface GmailAttachmentSaverDependencies {
  execute(input: { argv: string[]; rawOutput: true }, ctx: ToolContext): Promise<{ stdout: string }>;
  save(ctx: SaveContext, scope: WorkspaceScope, path: string, bytes: Uint8Array, mediaType: string): Promise<{ byteSize: number }>;
  workspaces(ctx: SaveContext): Promise<ReadonlyArray<{ readonly mountPoint: WorkspaceScope }>>;
}

function refusal(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "input", code, correction, reason, retryable: true, sideEffectStatus: "not_started" });
}

function saveToInvalid(): ModelFacingError {
  return refusal(
    "AGENT_GOOGLE_WORKSPACE_SAVE_TO_INVALID",
    "saveTo — путь нового файла внутри рабочей папки чата и только для gmail users messages attachments get.",
    "Передайте saveTo вида /workspace/personal/inbox/имя.pdf вместе с gmail users messages attachments get.",
  );
}

function isAttachmentGet(argv: readonly string[]): boolean {
  return ATTACHMENT_GET.every((segment, index) => argv[index] === segment);
}

export function gmailAttachmentSaveRefusal(argv: readonly string[], saveTo: string | undefined): ModelFacingError | null {
  const get = isAttachmentGet(argv) && argv.at(-1) !== "--help";
  if (get && saveTo === undefined) {
    return refusal(
      "AGENT_GOOGLE_WORKSPACE_SAVE_TO_REQUIRED",
      "Вложение письма сохраняется только в файл.",
      "Передайте saveTo — путь в рабочей папке, например /workspace/personal/inbox/blank.pdf.",
    );
  }
  return !get && saveTo !== undefined ? saveToInvalid() : null;
}

function decodedData(stdout: string): Buffer {
  let data: unknown;
  try {
    data = (JSON.parse(stdout) as { data?: unknown }).data;
  } catch {
    data = undefined;
  }
  if (typeof data !== "string" || !/^[A-Za-z0-9_-]*={0,2}$/u.test(data)) {
    throw refusal(
      "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_INVALID",
      "Google вернул вложение без содержимого.",
      "Проверьте messageId и id вложения через gmail users messages get и повторите.",
    );
  }
  return Buffer.from(data, "base64url");
}

export function createGmailAttachmentSaver(dependencies: GmailAttachmentSaverDependencies) {
  return async function save(argv: readonly string[], saveTo: string, ctx: ToolContext) {
    const match = SAVE_TO.exec(saveTo);
    const segments = match?.[2]!.split("/") ?? [];
    const mounts = new Set((await dependencies.workspaces(ctx)).map((mount) => mount.mountPoint));
    if (match === null || !mounts.has(match[1] as WorkspaceScope) || segments.some((part) => part === "" || part === "." || part === "..")) {
      throw saveToInvalid();
    }
    let output: { stdout: string };
    try {
      output = await dependencies.execute({ argv: [...argv], rawOutput: true }, ctx);
    } catch (error) {
      if (!isAppError(error) || error.code !== "AGENT_GOOGLE_WORKSPACE_OUTPUT_TOO_LARGE") throw error;
      throw refusal(
        "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_TOO_LARGE_TO_SAVE",
        "Вложение больше 7 МБ — сохранить его нельзя.",
        "Скажите человеку, что этот файл придётся скачать вручную.",
      );
    }
    const bytes = decodedData(output.stdout);
    try {
      await dependencies.save(ctx, match[1] as WorkspaceScope, match[2]!, bytes, MEDIA_TYPE);
    } catch (error) {
      if (!isAppError(error) || error.code !== "AGENT_WORKSPACE_FILE_EXISTS") throw error;
      throw refusal(
        "AGENT_GOOGLE_WORKSPACE_SAVE_TO_EXISTS",
        `Файл ${saveTo} уже есть.`,
        "Выберите другое имя или работайте с уже сохранённым файлом.",
      );
    }
    console.info(JSON.stringify({ bytes: bytes.byteLength, code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_SAVED" }));
    return { bytes: bytes.byteLength, completed: true, savedTo: saveTo };
  };
}

export const saveGmailAttachment = createGmailAttachmentSaver({
  execute: (input, ctx) => executeGoogleWorkspace(input, ctx),
  save: saveCallerFile,
  workspaces: callerWorkspaces,
});
