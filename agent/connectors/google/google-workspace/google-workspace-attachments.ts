/**
 * Files a Gmail letter attaches, prepared outside the credentialed container (#618).
 *
 * Exports:
 * - `StagedGoogleWorkspaceCommand`: the command as the runner gets it, with the copies of its files.
 * - `createGoogleWorkspaceAttachmentStager`: injectable preparation; `stageGoogleWorkspaceAttachments` is the
 *   production one.
 *
 * The model names files of the chat's folder (`/workspace/<scope>/…`). The application reads each through the core's
 * workspace storage, which confines the path to a folder the chat may use and refuses links, so nothing the model
 * wrote can point at the container's token. The command then names the runner's copy (`/attachments/<n>/<name>`) in
 * the same place and form, and the copies travel with the request (`google-workspace-attachment-policy.ts`).
 */
import { callerWorkspaces, readCallerFile, type WorkspaceScope } from "../../host/files.js";
import { isAppError, ModelFacingError, type ToolContext } from "../../host/tools.js";
import { MAX_ATTACHMENT_BYTES, stagedAttachmentPath } from "./google-workspace-attachment-policy.js";
import { googleWorkspaceAttachmentArguments } from "./google-workspace-command-check.js";

export interface StagedGoogleWorkspaceCommand {
  readonly argv: string[];
  readonly attachments: Array<{ readonly contentBase64: string; readonly name: string }>;
}

type FilesContext = Pick<ToolContext, "session">;

interface AttachmentStagerDependencies {
  read(ctx: FilesContext, scope: WorkspaceScope, path: string): Promise<{ readonly bytes: Buffer }>;
  workspaces(ctx: FilesContext): Promise<ReadonlyArray<{ readonly mountPoint: WorkspaceScope }>>;
}

const WORKSPACE_FILE = /^\/workspace\/(personal|family|group)\/(.+)$/u;

function refusal(code: string, reason: string, correction: string): ModelFacingError {
  return new ModelFacingError({ category: "input", code, correction, reason, retryable: true, sideEffectStatus: "not_started" });
}

function pathInvalid(value: string): ModelFacingError {
  return refusal(
    "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_PATH_INVALID",
    `Вложение ${value} не из рабочей папки этого чата.`,
    "Вложения можно брать только из рабочей папки чата (/workspace/personal/…, /workspace/family/…), не больше 10 файлов, и только в gmail +send, +reply, +reply-all, +forward.",
  );
}

export function createGoogleWorkspaceAttachmentStager(dependencies: AttachmentStagerDependencies) {
  return async function stage(argv: readonly string[], ctx: FilesContext): Promise<StagedGoogleWorkspaceCommand> {
    if (googleWorkspaceAttachmentArguments(argv).length === 0) return { argv: [...argv], attachments: [] };
    const mounts = new Set((await dependencies.workspaces(ctx)).map((mount) => mount.mountPoint));
    const staged = [...argv];
    const attachments: Array<{ contentBase64: string; name: string }> = [];
    let total = 0;
    for (let index = 0; index < staged.length; index += 1) {
      const argument = staged[index]!;
      const inline = argument.startsWith("--attach=");
      if (!inline && argument !== "-a" && argument !== "--attach") continue;
      const valueIndex = inline ? index : index + 1;
      const value = inline ? argument.slice("--attach=".length) : staged[valueIndex]!;
      const match = WORKSPACE_FILE.exec(value);
      if (match === null || !mounts.has(match[1] as WorkspaceScope)) throw pathInvalid(value);
      let bytes: Buffer;
      try {
        ({ bytes } = await dependencies.read(ctx, match[1] as WorkspaceScope, match[2]!));
      } catch (error) {
        if (!isAppError(error) || error.code !== "AGENT_WORKSPACE_FILE_NOT_FOUND") throw error;
        throw refusal(
          "AGENT_GOOGLE_WORKSPACE_ATTACHMENT_NOT_FOUND",
          `Файл для вложения не найден в рабочей папке: ${value}.`,
          "Проверьте путь через glob и передайте существующий файл.",
        );
      }
      total += bytes.byteLength;
      if (total > MAX_ATTACHMENT_BYTES) {
        throw refusal(
          "AGENT_GOOGLE_WORKSPACE_ATTACHMENTS_TOO_LARGE",
          "Вложения вместе больше 25 МБ — Gmail их не примет.",
          "Уменьшите файлы или отправьте их несколькими письмами.",
        );
      }
      const name = match[2]!.split("/").at(-1)!;
      const copy = stagedAttachmentPath(attachments.length, name);
      staged[valueIndex] = inline ? `--attach=${copy}` : copy;
      attachments.push({ contentBase64: bytes.toString("base64"), name });
      if (!inline) index += 1;
    }
    console.info(JSON.stringify({ bytes: total, code: "AGENT_GOOGLE_WORKSPACE_ATTACHMENTS_STAGED", files: attachments.length }));
    return { argv: staged, attachments };
  };
}

export const stageGoogleWorkspaceAttachments = createGoogleWorkspaceAttachmentStager({
  read: readCallerFile,
  workspaces: callerWorkspaces,
});
