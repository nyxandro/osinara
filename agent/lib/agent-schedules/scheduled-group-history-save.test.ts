/**
 * Scheduled group-history save tests.
 *
 * Constructs covered:
 * - A busy day is saved whole: every message in `chat.txt`, every file a bot may download in `files/`.
 * - A file over Telegram's 20 MB, a Telegram failure and the agent's own file are named, not dropped.
 * - Files never overwrite each other; a GIF keeps its own file and its real extension.
 * - A path outside the group's folder, a broken snapshot and a failed write stop the save.
 * - A window without messages writes nothing: a daily archive of a quiet day leaves no folder behind.
 */
import { describe, expect, it, vi } from "vitest";

import type { TelegramAttachment } from "../../runtime/telegram/inbound.js";
import { AppError } from "../app-error.js";
import { chunkScheduledGroupHistory, type ScheduledGroupHistoryEntry } from "./scheduled-group-history-chunker.js";
import {
  saveScheduledGroupHistory,
  type ScheduledGroupHistoryAttachment,
  type ScheduledGroupHistorySaveDetails,
  type ScheduledGroupHistorySaveWindow,
} from "./scheduled-group-history-save.js";

const MEGABYTE = 1024 * 1024;
const GIF_BYTES = Buffer.from("GIF89a-frame");
const MP4_BYTES = Buffer.from("\u0000\u0000\u0000\u0018ftypmp42");

function entry(sequence: number, overrides: Partial<ScheduledGroupHistoryEntry> = {}): ScheduledGroupHistoryEntry {
  return {
    actor: "user",
    content: `Сообщение ${sequence}`,
    displayName: "Участник",
    kind: "text",
    replyToSequence: null,
    sentAt: "2026-12-06T06:15:00+00:00",
    sequence: String(sequence),
    username: "member",
    ...overrides,
  };
}

function document(name: string | null, overrides: Partial<ScheduledGroupHistoryAttachment> = {}): ScheduledGroupHistoryAttachment {
  return {
    fileId: `file-${name ?? "unnamed"}`,
    fileName: name,
    fileUniqueId: null,
    kind: "document",
    mediaType: "application/pdf",
    size: 1_000,
    ...overrides,
  };
}

function window(
  entries: ScheduledGroupHistoryEntry[],
  details: Record<string, ScheduledGroupHistorySaveDetails> = {},
): ScheduledGroupHistorySaveWindow {
  return {
    details: new Map(Object.entries(details)),
    entries: chunkScheduledGroupHistory(entries).flat(),
    entryCount: entries.length,
    timeZone: "Europe/Moscow",
    windowEnd: "2026-12-06T21:00:00.000Z",
    windowStart: "2026-12-05T21:00:00.000Z",
  };
}

function fakeTelegram(overrides: Record<string, Buffer | Error> = {}) {
  return vi.fn(async (attachment: TelegramAttachment): Promise<Buffer> => {
    const override = overrides[attachment.fileId];
    if (override instanceof Error) throw override;
    if (override) return override;
    if ((attachment.size ?? 0) > 20 * MEGABYTE) {
      throw new AppError("AGENT_ATTACHMENT_DOWNLOAD_TOO_LARGE", "Telegram позволяет боту получить файл не более 20 МБ");
    }
    return Buffer.from(`bytes of ${attachment.fileId}`);
  });
}

function fakeWorkspace() {
  const files = new Map<string, { bytes: Uint8Array; mediaType: string }>();
  const order: string[] = [];
  const write = vi.fn(async (file: { bytes: Uint8Array; mediaType: string; path: string }) => {
    files.set(file.path, { bytes: file.bytes, mediaType: file.mediaType });
    order.push(file.path);
  });
  return { files, order, text: (path: string) => Buffer.from(files.get(path)!.bytes).toString("utf8"), write };
}

function busyDay(): ScheduledGroupHistorySaveWindow {
  const entries = Array.from({ length: 2_278 }, (_, index) => entry(index + 1, index + 1 === 6 ? { kind: "animation" } : {}));
  const details: Record<string, ScheduledGroupHistorySaveDetails> = {};
  // 103 ordinary documents on every 20th message, then four special files.
  for (let index = 1; index <= 103; index += 1) {
    details[String(index * 20)] = { attachment: document(`doc-${index}.pdf`), threadId: null };
  }
  details["5"] = { attachment: document("big.mp4", { mediaType: "video/mp4", size: 25 * MEGABYTE }), threadId: null };
  details["6"] = {
    attachment: document("preview.jpg", { fileId: "gif", kind: "animation", mediaType: "image/jpeg", size: 300_000 }),
    threadId: "7",
  };
  details["7"] = { attachment: document(null, { fileId: "photo-a", kind: "photo", mediaType: null }), threadId: null };
  details["8"] = { attachment: document(null, { fileId: "photo-b", kind: "photo", mediaType: null }), threadId: null };
  return window(entries, details);
}

describe("saveScheduledGroupHistory", () => {
  it("saves a busy day whole: every message, every file a bot may download, the big one named", async () => {
    const workspace = fakeWorkspace();
    const download = fakeTelegram({ gif: GIF_BYTES });

    const result = await saveScheduledGroupHistory("archive/2026-12-06", {
      download,
      readWindow: async () => busyDay(),
      write: workspace.write,
    });

    expect(result).toMatchObject({
      chatFile: "archive/2026-12-06/chat.txt",
      filesSaved: 106,
      filesSkipped: 1,
      messages: 2_278,
      skippedFiles: [{ message: "5", name: "big.mp4", reason: "too_large" }],
    });
    const chat = workspace.text("archive/2026-12-06/chat.txt");
    expect(chat.split("\n").filter((line) => /^\[2026-12-06 09:15\] #\d+ /u.test(line))).toHaveLength(2_278);
    expect(result.characters).toBe(chat.length);
    expect(chat).toContain("#5 Участник (@member): [файл не скачан: «big.mp4», 25,0 МБ — больше 20 МБ, ограничение Telegram] Сообщение 5");
    expect(chat).toContain("#6 Участник (@member), тема 7: [гифка] [файл: files/6-animation.gif] Сообщение 6");
    expect(workspace.files.get("archive/2026-12-06/files/6-animation.gif")).toEqual({ bytes: GIF_BYTES, mediaType: "image/gif" });
    expect(workspace.files.has("archive/2026-12-06/files/7-photo.jpg")).toBe(true);
    expect(workspace.files.has("archive/2026-12-06/files/8-photo.jpg")).toBe(true);
    expect([...workspace.files.keys()].filter((path) => path.includes("/files/"))).toHaveLength(106);
    expect(workspace.order.at(-1)).toBe("archive/2026-12-06/chat.txt");
  });

  it("keeps a GIF sent as video under its real extension", async () => {
    const workspace = fakeWorkspace();
    await saveScheduledGroupHistory("day", {
      download: fakeTelegram({ gif: MP4_BYTES }),
      readWindow: async () => window([entry(1, { kind: "animation" })], {
        1: { attachment: document("preview.jpg", { fileId: "gif", kind: "animation" }), threadId: null },
      }),
      write: workspace.write,
    });

    expect(workspace.files.get("day/files/1-animation.mp4")).toEqual({ bytes: MP4_BYTES, mediaType: "video/mp4" });
  });

  it("names a file Telegram failed to give and the agent's own file without asking Telegram", async () => {
    const workspace = fakeWorkspace();
    const download = fakeTelegram({
      broken: new AppError("AGENT_ATTACHMENT_DOWNLOAD_FAILED", "Не удалось получить файл из Telegram"),
    });

    const result = await saveScheduledGroupHistory("day", {
      download,
      readWindow: async () => window([entry(1), entry(2, { actor: "agent_self" }), entry(3)], {
        1: { attachment: document("broken.pdf", { fileId: "broken" }), threadId: null },
        2: { attachment: document("plan.pdf", { fileId: null }), threadId: null },
        3: { attachment: document("ok.pdf"), threadId: null },
      }),
      write: workspace.write,
    });

    expect(result).toMatchObject({
      filesSaved: 1,
      filesSkipped: 2,
      skippedFiles: [
        { message: "1", name: "broken.pdf", reason: "telegram_failure" },
        { message: "2", name: "plan.pdf", reason: "no_telegram_copy" },
      ],
    });
    expect(download).toHaveBeenCalledTimes(2);
    expect(workspace.text("day/chat.txt")).toContain("[файл не скачан: «plan.pdf» — отправлен ботом, копии в Telegram нет]");
  });

  it("keeps file names inside files/ and readable", async () => {
    const workspace = fakeWorkspace();
    await saveScheduledGroupHistory("day/", {
      download: fakeTelegram(),
      readWindow: async () => window([entry(1), entry(2), entry(3)], {
        1: { attachment: document("../etc\\passwd\u0000.pdf"), threadId: null },
        2: { attachment: document(".."), threadId: null },
        3: { attachment: document(`${"д".repeat(300)}.xlsx`), threadId: null },
      }),
      write: workspace.write,
    });

    const saved = [...workspace.files.keys()].filter((path) => path.includes("/files/"));
    expect(saved).toEqual([
      "day/files/1-.._etc_passwd_.pdf",
      "day/files/2-document",
      `day/files/3-${"д".repeat(115)}.xlsx`,
    ]);
  });

  it.each(["../x", "/abs", "a//b", "a/./b", "", "/", "п".repeat(201)])(
    "refuses the folder %j before reading anything",
    async (folder) => {
      const readWindow = vi.fn();
      const write = vi.fn();
      await expect(saveScheduledGroupHistory(folder, { download: fakeTelegram(), readWindow, write }))
        .rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SAVE_PATH_INVALID" });
      expect(readWindow).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    },
  );

  it("stops without chat.txt when the disk refuses a write", async () => {
    const workspace = fakeWorkspace();
    const write = vi.fn(async (file: { bytes: Uint8Array; mediaType: string; path: string }) => {
      if (file.path.endsWith("chat.txt")) throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      await workspace.write(file);
    });

    const failure = await saveScheduledGroupHistory("day", {
      download: fakeTelegram(),
      readWindow: async () => window([entry(1)]),
      write,
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SAVE_FAILED" });
    expect((failure as Error).cause).toMatchObject({ code: "ENOSPC" });
  });

  it("fails on a download fault of the server's own code instead of calling it Telegram's", async () => {
    const workspace = fakeWorkspace();
    const failure = await saveScheduledGroupHistory("day", {
      download: fakeTelegram({ "file-a.pdf": new TypeError("Cannot read properties of undefined") }),
      readWindow: async () => window([entry(1)], { 1: { attachment: document("a.pdf"), threadId: null } }),
      write: workspace.write,
    }).catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SAVE_FAILED" });
    expect(workspace.files.has("day/chat.txt")).toBe(false);
  });

  it("refuses a snapshot that lost messages", async () => {
    const broken = { ...window([entry(1), entry(2)]), entryCount: 3 };
    await expect(saveScheduledGroupHistory("day", {
      download: fakeTelegram(),
      readWindow: async () => broken,
      write: fakeWorkspace().write,
    })).rejects.toMatchObject({ code: "AGENT_SCHEDULE_HISTORY_SNAPSHOT_INVALID" });
  });

  it("writes nothing for a window without messages", async () => {
    const workspace = fakeWorkspace();

    await expect(saveScheduledGroupHistory("archive/2026-12-06", {
      download: fakeTelegram(),
      readWindow: async () => window([]),
      write: workspace.write,
    })).resolves.toMatchObject({ chatFile: null, filesSaved: 0, messages: 0 });
    expect(workspace.write).not.toHaveBeenCalled();
  });
});
