/**
 * Saves a scheduled run's group-history window verbatim into the group's folder.
 *
 * Exports:
 * - `ScheduledGroupHistoryAttachment`: the journal's attachment of one message.
 * - `ScheduledGroupHistorySaveDetails`: what the snapshot leaves out of a message: topic and attachment.
 * - `ScheduledGroupHistorySaveWindow`: the run's stored snapshot plus those details.
 * - `saveScheduledGroupHistory`: writes `files/` first and `chat.txt` last, and reports what was saved; a
 *   window without messages writes nothing, so a quiet day leaves no folder the run cannot remove.
 *
 * Key constructs:
 * - Text comes from the run's frozen snapshot, so the file holds what the model would read.
 * - Files are the original bytes from Telegram, one at a time, below `materializeTelegramAttachment`:
 *   that one writes into `inbox/`, turns a GIF into a still and fails on a file that did not come.
 */
import type { TelegramAttachment } from "../../runtime/telegram/inbound.js";
import { AppError, isAppError } from "../app-error.js";
import { unreceivedFileReason } from "../unreceived-telegram-files.js";
import { validateWorkspacePath } from "../workspaces/workspace-path.js";
import { mergeScheduledGroupHistoryParts, type ScheduledGroupHistoryEntry } from "./scheduled-group-history-chunker.js";
import {
  formatScheduledGroupHistoryText,
  type ScheduledGroupHistoryFileLine,
  type ScheduledGroupHistorySkipReason,
} from "./scheduled-group-history-text.js";

// Leaves room under the workspace's 512-character path for `files/{number}-{name}`.
const FOLDER_MAX_CHARACTERS = 200;
const FILE_NAME_MAX_CHARACTERS = 120;
const EXTENSION_MAX_CHARACTERS = 16;
const GIF_SIGNATURE = "GIF8";

export interface ScheduledGroupHistoryAttachment {
  readonly fileId: string | null;
  readonly fileName: string | null;
  readonly fileUniqueId: string | null;
  readonly kind: TelegramAttachment["kind"];
  readonly mediaType: string | null;
  readonly size: number | null;
}

export interface ScheduledGroupHistorySaveDetails {
  readonly attachment: ScheduledGroupHistoryAttachment | null;
  readonly threadId: string | null;
}

export interface ScheduledGroupHistorySaveWindow {
  /** Keyed by message number; a message with neither a topic nor an attachment is absent. */
  readonly details: ReadonlyMap<string, ScheduledGroupHistorySaveDetails>;
  /** Stored chunk entries in order, long messages still split into parts. */
  readonly entries: readonly ScheduledGroupHistoryEntry[];
  readonly entryCount: number;
  readonly timeZone: string;
  readonly windowEnd: string;
  readonly windowStart: string;
}

interface SaveDependencies {
  download(attachment: TelegramAttachment): Promise<Buffer>;
  readWindow(): Promise<ScheduledGroupHistorySaveWindow>;
  write(file: { bytes: Uint8Array; mediaType: string; path: string }): Promise<void>;
}

function pathInvalid(cause?: unknown): AppError {
  return new AppError(
    "AGENT_SCHEDULE_HISTORY_SAVE_PATH_INVALID",
    `Папка для истории — относительный путь внутри папки группы, без «..», «.» и пустых частей, до ${FOLDER_MAX_CHARACTERS} знаков`,
    { cause, isExpectedRefusal: true },
  );
}

function saveFailed(cause: unknown): AppError {
  return new AppError(
    "AGENT_SCHEDULE_HISTORY_SAVE_FAILED",
    "Не удалось сохранить историю группы в файлы. Попробуйте позже",
    { cause },
  );
}

function saveFolder(folder: string): string {
  const trimmed = folder.replace(/\/+$/u, "");
  if (trimmed.length > FOLDER_MAX_CHARACTERS) throw pathInvalid();
  try {
    return validateWorkspacePath(trimmed);
  } catch (error) {
    throw pathInvalid(error);
  }
}

function fittedName(name: string): string {
  const points = [...name];
  if (points.length <= FILE_NAME_MAX_CHARACTERS) return name;
  const dot = name.lastIndexOf(".");
  const extension = dot > 0 && name.length - dot <= EXTENSION_MAX_CHARACTERS ? name.slice(dot) : "";
  return points.slice(0, FILE_NAME_MAX_CHARACTERS - extension.length).join("") + extension;
}

/** The journal's own name, made safe as one path segment; the kind names a file sent without one. */
function sourceName(attachment: ScheduledGroupHistoryAttachment): string {
  const cleaned = (attachment.fileName ?? "").replace(/[\u0000-\u001f\u007f/\\]/gu, "_").trim();
  if (cleaned !== "" && cleaned !== "." && cleaned !== "..") return fittedName(cleaned);
  return attachment.kind === "photo" ? "photo.jpg" : "document";
}

/** A GIF's journal name and type are its still's; the saved file is its own, GIF or MP4 video. */
function savedFile(attachment: ScheduledGroupHistoryAttachment, bytes: Buffer): { mediaType: string; name: string } {
  if (attachment.kind === "animation") {
    return bytes.subarray(0, GIF_SIGNATURE.length).toString("latin1") === GIF_SIGNATURE
      ? { mediaType: "image/gif", name: "animation.gif" }
      : { mediaType: "video/mp4", name: "animation.mp4" };
  }
  const fallbackType = attachment.kind === "photo" ? "image/jpeg" : "application/octet-stream";
  return { mediaType: attachment.mediaType ?? fallbackType, name: sourceName(attachment) };
}

function telegramAttachment(attachment: ScheduledGroupHistoryAttachment, fileId: string): TelegramAttachment {
  return {
    fileId,
    kind: attachment.kind,
    ...(attachment.fileName === null ? {} : { fileName: attachment.fileName }),
    ...(attachment.fileUniqueId === null ? {} : { fileUniqueId: attachment.fileUniqueId }),
    ...(attachment.mediaType === null ? {} : { mediaType: attachment.mediaType }),
    ...(attachment.size === null ? {} : { size: attachment.size }),
  };
}

async function write(dependencies: SaveDependencies, file: { bytes: Uint8Array; mediaType: string; path: string }) {
  try {
    await dependencies.write(file);
  } catch (error) {
    // Workspace refusals already carry their own code and words; anything else is the disk or the database.
    throw isAppError(error) ? error : saveFailed(error);
  }
}

async function saveAttachment(
  dependencies: SaveDependencies,
  folder: string,
  sequence: string,
  attachment: ScheduledGroupHistoryAttachment,
): Promise<ScheduledGroupHistoryFileLine> {
  const skipped = (reason: ScheduledGroupHistorySkipReason): ScheduledGroupHistoryFileLine => ({
    kind: "skipped", name: sourceName(attachment), reason, size: attachment.size,
  });
  if (attachment.fileId === null) return skipped("no_telegram_copy");
  let bytes: Buffer;
  try {
    bytes = await dependencies.download(telegramAttachment(attachment, attachment.fileId));
  } catch (error) {
    const reason = unreceivedFileReason(error);
    if (reason === null) throw saveFailed(error);
    return skipped(reason);
  }
  const file = savedFile(attachment, bytes);
  const path = `files/${sequence}-${file.name}`;
  await write(dependencies, { bytes, mediaType: file.mediaType, path: `${folder}/${path}` });
  return { kind: "saved", path };
}

export async function saveScheduledGroupHistory(folder: string, dependencies: SaveDependencies) {
  const target = saveFolder(folder);
  const window = await dependencies.readWindow();
  const entries = mergeScheduledGroupHistoryParts(window.entries);
  if (entries.length !== window.entryCount) {
    throw new AppError(
      "AGENT_SCHEDULE_HISTORY_SNAPSHOT_INVALID",
      "Снимок истории группы повреждён: в нём не хватает сообщений",
    );
  }

  if (entries.length === 0) {
    return {
      characters: 0, chatFile: null, filesSaved: 0, filesSkipped: 0, messages: 0, skippedFiles: [],
      windowEnd: window.windowEnd, windowStart: window.windowStart,
    };
  }

  const messages = [];
  const skippedFiles: { message: string; name: string; reason: ScheduledGroupHistorySkipReason }[] = [];
  let filesSaved = 0;
  // One file at a time: a busy day holds about a hundred, each up to 20 MB in memory.
  for (const entry of entries) {
    const details = window.details.get(entry.sequence) ?? null;
    const attachment = details?.attachment ?? null;
    const file = attachment === null ? null : await saveAttachment(dependencies, target, entry.sequence, attachment);
    if (file?.kind === "saved") filesSaved += 1;
    if (file?.kind === "skipped") skippedFiles.push({ message: entry.sequence, name: file.name, reason: file.reason });
    messages.push({ ...entry, file, threadId: details?.threadId ?? null });
  }

  const text = formatScheduledGroupHistoryText({
    messages,
    timeZone: window.timeZone,
    windowEnd: window.windowEnd,
    windowStart: window.windowStart,
  });
  const chatFile = `${target}/chat.txt`;
  await write(dependencies, { bytes: Buffer.from(text, "utf8"), mediaType: "text/plain", path: chatFile });
  return {
    characters: text.length,
    chatFile,
    filesSaved,
    filesSkipped: skippedFiles.length,
    messages: entries.length,
    skippedFiles,
    windowEnd: window.windowEnd,
    windowStart: window.windowStart,
  };
}
