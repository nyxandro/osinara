/**
 * Persistent workspace image inspection tests.
 *
 * Constructs covered:
 * - `createWorkspaceImageInspector`: authorized bytes are sent to vision with the user's question.
 * - Telegram inbox images resolve by stable message ID instead of a model-copied filename.
 * - Opaque journal attachments are downloaded and analyzed without a workspace write; a GIF by its
 *   middle frame.
 * - Revoked live attachment access stops before Telegram download and vision analysis.
 * - Non-image and provider-oversized files fail before a paid model call.
 * - Provider failures are normalized for persisted and ephemeral Telegram images.
 */
import { describe, expect, it, vi } from "vitest";

import { VISION_MAX_FILE_BYTES } from "../../config.js";
import { createWorkspaceImageInspector } from "./workspace-image-inspection.js";

const auth = {
  familyId: "family-1",
  groupId: null,
  groupType: null,
  role: "owner" as const,
  telegramChatType: "private" as const,
  userId: "user-1",
};
const authorizeScope = vi.fn(async () => undefined);
// The avatar branch has its own tests in telegram-avatars/; these inspections never reach it.
const avatarDependencies = { avatarSource: { download: vi.fn(), lookup: vi.fn(), ownUserId: vi.fn() }, findAvatarAuthor: vi.fn(), saveOwnAvatar: vi.fn() };
// These inspections carry no GIF, so nothing may cut a still.
const noAnimationStill = vi.fn(async () => { throw new Error("no GIF in this inspection"); });

describe("createWorkspaceImageInspector", () => {
  it("analyzes an authorized persisted image", async () => {
    const analyze = vi.fn().mockResolvedValue("На изображении семейный календарь.");
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      readBinary: vi.fn().mockResolvedValue({
        bytes: Buffer.from("image"),
        file: { mediaType: "image/png", path: "photos/calendar.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(inspect(auth, {
      path: "photos/calendar.png",
      question: "Что изображено?",
      scope: "personal",
    })).resolves.toMatchObject({ analysis: "На изображении семейный календарь." });
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({
      mediaType: "image/png",
      question: "Что изображено?",
    }));
  });

  it("rejects a document instead of sending unsupported content to the vision model", async () => {
    const analyze = vi.fn();
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      readBinary: vi.fn().mockResolvedValue({
        bytes: Buffer.from("document"),
        file: { mediaType: "application/pdf", path: "docs/report.pdf" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(inspect(auth, {
      path: "docs/report.pdf",
      question: "Что внутри?",
      scope: "personal",
    })).rejects.toThrowError(/AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED/);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("rejects an image above the native provider limit before a paid call", async () => {
    const analyze = vi.fn();
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      readBinary: vi.fn().mockResolvedValue({
        bytes: new Uint8Array(VISION_MAX_FILE_BYTES + 1),
        file: { mediaType: "image/png", path: "photos/oversized.png" },
        workspaceId: "workspace-1",
      }),
      readTelegramInboxAttachment: vi.fn(),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(inspect(auth, {
      path: "photos/oversized.png",
      question: "Что изображено?",
      scope: "personal",
    })).rejects.toThrowError(/AGENT_WORKSPACE_VISION_FILE_TOO_LARGE/);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("resolves a Telegram image by message ID without copying its untrusted filename", async () => {
    const analyze = vi.fn().mockResolvedValue("На изображении человек.");
    const readTelegramInboxAttachment = vi.fn().mockResolvedValue({
      bytes: Buffer.from("image"),
      file: {
        mediaType: "image/jpeg",
        path: "inbox/773/очень-длинное-имя.jpg",
        scope: "personal",
      },
      workspaceId: "workspace-1",
    });
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      readBinary: vi.fn(),
      readTelegramInboxAttachment,
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
    });

    await expect(inspect(auth, {
      question: "Что изображено?",
      scope: "personal",
      telegramMessageId: "773",
    })).resolves.toMatchObject({
      analysis: "На изображении человек.",
      path: "inbox/773/очень-длинное-имя.jpg",
    });
    expect(readTelegramInboxAttachment).toHaveBeenCalledWith(auth, "personal", "773");
  });

  it("analyzes an opaque Telegram attachment entirely in memory", async () => {
    const analyze = vi.fn().mockResolvedValue("На изображении схема.");
    const downloadTelegramAttachment = vi.fn().mockResolvedValue(
      Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
    );
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      downloadTelegramAttachment,
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "secret-file-id",
          fileName: "scheme.png",
          kind: "document",
          mediaType: "image/png",
          size: 16,
        },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "external",
      role: "external",
      telegramChatType: "supergroup",
      userId: null,
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      question: "Что изображено?",
      scope: "group",
    })).resolves.toEqual({
      analysis: "На изображении схема.",
      scope: "group",
      source: {
        attachmentId: "00000000-0000-4000-8000-000000000041",
        kind: "document",
        mediaType: "image/png",
        size: 16,
        telegramMessageId: "41",
      },
    });
    expect(downloadTelegramAttachment).toHaveBeenCalledOnce();
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ mediaType: "image/png" }));
  });

  // The size of a GIF's file is not the size of its picture: only the frame meets the vision limit.
  it("looks at the middle frame of a group GIF, however large its file", async () => {
    const mp4 = Buffer.from("mp4 bytes");
    const still = Buffer.from("ffd8ffe000104a46494600010100000100010000", "hex");
    const analyze = vi.fn().mockResolvedValue("Человек закрывает уши.");
    const extractAnimationStill = vi.fn().mockResolvedValue(still);
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      analyze,
      authorizeScope,
      downloadTelegramAttachment: vi.fn().mockResolvedValue(mp4),
      extractAnimationStill,
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "gif-file-id",
          fileName: "preview.jpg",
          kind: "animation",
          mediaType: "image/jpeg",
          size: VISION_MAX_FILE_BYTES + 1,
        },
        chatId: "-1001",
        messageId: "44",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "family_private",
      role: "member",
      telegramChatType: "supergroup",
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000044",
      question: "Что на гифке?",
      scope: "family",
    })).resolves.toEqual({
      analysis: "Человек закрывает уши.",
      scope: "family",
      source: {
        attachmentId: "00000000-0000-4000-8000-000000000044",
        kind: "animation",
        mediaType: "image/jpeg",
        size: still.byteLength,
        telegramMessageId: "44",
      },
    });
    expect(extractAnimationStill).toHaveBeenCalledWith(mp4);
    expect(analyze).toHaveBeenCalledWith(expect.objectContaining({ bytes: still, mediaType: "image/jpeg" }));
  });

  it("does not download bytes or call vision after live attachment access is revoked", async () => {
    const analyze = vi.fn();
    const downloadTelegramAttachment = vi.fn();
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      downloadTelegramAttachment,
      findTelegramAttachment: vi.fn().mockRejectedValue(new Error(
        "AGENT_TELEGRAM_ATTACHMENT_ACCESS_REVOKED: Доступ к вложению был отозван",
      )),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "family_private",
      telegramChatType: "supergroup",
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      question: "Что изображено?",
      scope: "family",
    })).rejects.toThrowError(/AGENT_TELEGRAM_ATTACHMENT_ACCESS_REVOKED/);
    expect(downloadTelegramAttachment).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
  });

  it("does not download bytes or call vision after the external trust zone is removed", async () => {
    const analyze = vi.fn();
    const downloadTelegramAttachment = vi.fn();
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      downloadTelegramAttachment,
      findTelegramAttachment: vi.fn().mockRejectedValue(new Error(
        "AGENT_TELEGRAM_ATTACHMENT_NOT_FOUND: Trust zone группы больше не существует",
      )),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "external",
      role: "external",
      telegramChatType: "supergroup",
      userId: null,
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      question: "Что изображено?",
      scope: "group",
    })).rejects.toThrowError(/AGENT_TELEGRAM_ATTACHMENT_NOT_FOUND/);
    expect(downloadTelegramAttachment).not.toHaveBeenCalled();
    expect(analyze).not.toHaveBeenCalled();
  });

  it("rejects a disguised image document before a paid vision call", async () => {
    const analyze = vi.fn();
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze,
      authorizeScope,
      downloadTelegramAttachment: vi.fn().mockResolvedValue(Buffer.from("plain text")),
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "secret-file-id",
          fileName: "fake.png",
          kind: "document",
          mediaType: "image/png",
        },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "external",
      role: "external",
      telegramChatType: "supergroup",
      userId: null,
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      question: "Что изображено?",
      scope: "group",
    })).rejects.toThrowError(/AGENT_WORKSPACE_VISION_TYPE_UNSUPPORTED/);
    expect(analyze).not.toHaveBeenCalled();
  });

  it("normalizes a raw vision provider failure without exposing provider internals", async () => {
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze: vi.fn().mockRejectedValue(new Error("upstream API key invalid")),
      authorizeScope: vi.fn(async () => undefined),
      downloadTelegramAttachment: vi.fn(),
      findTelegramAttachment: vi.fn(),
      readBinary: vi.fn().mockResolvedValue({
        bytes: Buffer.from("image"),
        file: { mediaType: "image/png", path: "image.png", scope: "personal" },
      }),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect(auth, {
      path: "image.png",
      question: "Что изображено?",
      scope: "personal",
    })).rejects.toMatchObject({
      contract: {
        code: "AGENT_WORKSPACE_VISION_PROVIDER_FAILED",
        retryable: false,
        sideEffectStatus: "not_started",
      },
    });
  });

  it("normalizes a vision provider failure for an opaque Telegram attachment", async () => {
    const inspect = createWorkspaceImageInspector({
      ...avatarDependencies,
      extractAnimationStill: noAnimationStill,
      analyze: vi.fn().mockRejectedValue(new Error("upstream API key invalid")),
      authorizeScope: vi.fn(async () => undefined),
      downloadTelegramAttachment: vi.fn().mockResolvedValue(
        Buffer.from("89504e470d0a1a0a0000000d49484452", "hex"),
      ),
      findTelegramAttachment: vi.fn().mockResolvedValue({
        attachment: {
          fileId: "secret-file-id",
          fileName: "scheme.png",
          kind: "document",
          mediaType: "image/png",
          size: 16,
        },
        chatId: "-1001",
        messageId: "41",
      }),
      readBinary: vi.fn(),
      readTelegramInboxAttachment: vi.fn(),
    });

    await expect(inspect({
      ...auth,
      groupId: "group-1",
      groupType: "external",
      role: "external",
      telegramChatType: "supergroup",
      userId: null,
    }, {
      attachmentId: "00000000-0000-4000-8000-000000000041",
      question: "Что изображено?",
      scope: "group",
    })).rejects.toMatchObject({
      contract: {
        code: "AGENT_WORKSPACE_VISION_PROVIDER_FAILED",
        retryable: false,
        sideEffectStatus: "not_started",
      },
    });
  });
});
