/**
 * The built-in `write_file` tool: whole-file writes guarded by read-before-write.
 *
 * Exports:
 * - `writeFile`: the built-in definition the model sees as `write_file`.
 * - `executeWriteFileOnSandbox`, `WriteFileInput`, `WriteFileResult`: the execution. An existing
 *   file is overwritten only after `read_file` saw its current content. The refusal is an application
 *   error: the wrapper of a group's tools hides every other one, and the model went round the guard (#650).
 *
 * The sandbox and the stamp store come from the tool context.
 * Contains code adapted from eve 0.40.0 (Apache-2.0); see THIRD_PARTY_NOTICES.md.
 */
import { z } from "zod";

import { ModelFacingError } from "../../lib/model-facing-error.js";
import { resolveAbsoluteFilePath } from "../sandbox/paths.js";
import type { SandboxSession } from "../sandbox/types.js";
import type { SessionToolState } from "../session/tool-state.js";
import { defineTool } from "../tool.js";
import { createReadFileStamp, normalizeModelPath } from "./file-state.js";

export const WRITE_FILE_INPUT_SCHEMA = z.strictObject({
  content: z.string().describe("Complete replacement file contents."),
  filePath: z.string().describe("The absolute path to the file to write. A leading $HOME is supported."),
});

export type WriteFileInput = z.infer<typeof WRITE_FILE_INPUT_SCHEMA>;

export interface WriteFileResult {
  readonly existed: boolean;
  readonly path: string;
}

function overwriteRefusal(code: "AGENT_FILE_CHANGED_SINCE_READ" | "AGENT_FILE_NOT_READ", filePath: string, reason: string): ModelFacingError {
  return new ModelFacingError({
    category: "conflict",
    code,
    correction: `Файл остался как был. Прочитайте ${filePath} через read_file, перенесите в новый текст всё нужное и повторите запись один раз.`,
    reason,
    retryable: true,
    sideEffectStatus: "not_started",
  });
}

export async function executeWriteFileOnSandbox(
  sandbox: Pick<SandboxSession, "readTextFile" | "run" | "writeTextFile">,
  state: Pick<SessionToolState, "readFileStamp" | "writeFileStamp">,
  args: WriteFileInput,
): Promise<WriteFileResult> {
  const { filePath, content } = args;
  const resolvedPath = await resolveAbsoluteFilePath(sandbox, filePath);
  const normalizedPath = normalizeModelPath(resolvedPath);
  // Stale-write detection hashes the current content, so even a new file is read first.
  const currentContent = await sandbox.readTextFile({ path: resolvedPath });
  if (currentContent === null) {
    await sandbox.writeTextFile({ content, path: resolvedPath });
    await state.writeFileStamp(normalizedPath, createReadFileStamp({ content, filePath: normalizedPath }));
    return { existed: false, path: normalizedPath };
  }

  const storedStamp = await state.readFileStamp(normalizedPath);
  if (storedStamp === undefined) {
    throw overwriteRefusal("AGENT_FILE_NOT_READ", filePath, "Такой файл уже есть, а его содержимое в этой сессии не читали: запись стёрла бы его вслепую.");
  }
  const currentStamp = createReadFileStamp({ content: currentContent, filePath: normalizedPath });
  if (currentStamp.contentHash !== storedStamp.contentHash || currentStamp.byteLength !== storedStamp.byteLength) {
    throw overwriteRefusal("AGENT_FILE_CHANGED_SINCE_READ", filePath, "Файл изменился после последнего чтения, например командой в bash: запись стёрла бы эти изменения.");
  }

  await sandbox.writeTextFile({ content, path: resolvedPath });
  await state.writeFileStamp(normalizedPath, createReadFileStamp({ content, filePath: normalizedPath }));
  return { existed: true, path: normalizedPath };
}

export const writeFile = defineTool({
  description: [
    "Create a file or fully replace its content: a note, a report, a table, an HTML page, code or a file of any other text format the task needs.",
    "Read an existing file through read_file first, otherwise the write is refused.",
  ].join(" "),
  async execute(input, ctx) {
    return await executeWriteFileOnSandbox(await ctx.getSandbox(), ctx.state, input);
  },
  inputSchema: WRITE_FILE_INPUT_SCHEMA,
});
