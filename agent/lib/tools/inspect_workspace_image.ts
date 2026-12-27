/**
 * Persistent workspace image inspection tool.
 *
 * Export:
 * - `inspect_workspace_image` tool over a path, Telegram inbox, opaque journal reference, or the
 *   current Telegram avatar of the author of a message in this chat.
 *
 * Key constructs:
 * - Object-shaped model schema avoids root anyOf in tool descriptors.
 * - Input validation enforces exactly one image source before workspace authorization.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import { requireWorkspaceAuthorization } from "../workspaces/workspace-context.js";
import { inspectWorkspaceImage } from "../workspaces/workspace-image-inspection.js";
import {
  requireInputRecord,
  requireOnlyFields,
  requiredEnum,
  requiredString,
  requiredUuid,
  toolInputError,
} from "../tool-input-validation.js";

const INPUT_ERROR_CODE = "AGENT_WORKSPACE_IMAGE_INPUT_INVALID";
const SCOPES = ["personal", "family", "group"] as const;
const TOP_LEVEL_FIELDS = ["attachmentId", "avatarOfSequence", "path", "question", "scope", "telegramMessageId"] as const;
const TELEGRAM_MESSAGE_ID_PATTERN = /^\d+$/u;
// A timeline number is a PostgreSQL bigint; 18 digits always fit. `self` is the agent's own avatar.
const AVATAR_PATTERN = /^(?:\d{1,18}|self)$/u;

const inspectWorkspaceImageSchema = z.object({
  attachmentId: z.uuid()
    .describe("The attachment UUID from <telegram_attachment_refs> or the log; do not pass it together with path or telegramMessageId")
    .optional(),
  avatarOfSequence: z.string().regex(AVATAR_PATTERN)
    .describe("For a person's current Telegram avatar: the #N timeline number of any of their messages, or sourceSequence of the current message, without #; \"self\" for your own avatar")
    .optional(),
  path: z.string().min(1).max(512)
    .describe("A path relative to the root of the chosen scope, for example photos/image.png; do not prepend the scope name")
    .optional(),
  question: z.string().min(1).max(4_000)
    .describe("A required specific question to the vision model about the image"),
  scope: z.enum(SCOPES)
    .describe("The required scope whose root path is resolved against"),
  telegramMessageId: z.string().regex(TELEGRAM_MESSAGE_ID_PATTERN)
    .describe("The Telegram message_id of the current message whose own attached image to inspect; never a #N timeline number and never for an avatar")
    .optional(),
}).passthrough();

function requireImageInput(input: Record<string, unknown>) {
  requireOnlyFields(input, TOP_LEVEL_FIELDS, "inspect_workspace_image", INPUT_ERROR_CODE);
  const path = input.path;
  const attachmentId = input.attachmentId;
  const avatarOfSequence = input.avatarOfSequence;
  const telegramMessageId = input.telegramMessageId;
  const hasPath = path !== undefined;
  const sourceCount = [attachmentId, avatarOfSequence, path, telegramMessageId].filter((value) => value !== undefined).length;
  if (sourceCount !== 1) {
    toolInputError(
      INPUT_ERROR_CODE,
      "Для inspect_workspace_image передайте ровно один источник: attachmentId, avatarOfSequence, path или telegramMessageId",
    );
  }
  const common = {
    question: requiredString(input, "question", INPUT_ERROR_CODE, "Что изображено?", { maxLength: 4_000 }),
    scope: requiredEnum(input, "scope", SCOPES, INPUT_ERROR_CODE),
  };
  if (attachmentId !== undefined) {
    return {
      ...common,
      attachmentId: requiredUuid(input, "attachmentId", INPUT_ERROR_CODE, "attachmentId"),
    };
  }
  if (avatarOfSequence !== undefined) {
    const sequence = requiredString(input, "avatarOfSequence", INPUT_ERROR_CODE, "53247");
    if (!AVATAR_PATTERN.test(sequence)) {
      toolInputError(INPUT_ERROR_CODE, "avatarOfSequence должен быть номером сообщения из ленты без #, например \"53247\", или словом \"self\" для твоей собственной аватарки");
    }
    return { ...common, avatarOfSequence: sequence };
  }
  if (hasPath) {
    return {
      ...common,
      path: requiredString(input, "path", INPUT_ERROR_CODE, "photos/image.png", { maxLength: 512 }),
    };
  }
  const messageId = requiredString(input, "telegramMessageId", INPUT_ERROR_CODE, "773");
  if (!TELEGRAM_MESSAGE_ID_PATTERN.test(messageId)) {
    toolInputError(INPUT_ERROR_CODE, "telegramMessageId должен быть строкой с числовым ID сообщения Telegram, например \"773\"");
  }
  return { ...common, telegramMessageId: messageId };
}

const TOOL_DESCRIPTION = [
  "When to use: a specific question about an image of the workspace or Telegram.",
  "When not to use: a file that is no image.",
  "Input: for the reply ancestry or <telegram_attachment_refs> pass attachmentId; for the current Telegram attachment use {\"telegramMessageId\":\"773\",\"scope\":\"personal\",\"question\":\"Что изображено?\"}; for a file use a relative path {\"path\":\"photos/image.png\",\"scope\":\"personal\",\"question\":\"Что изображено?\"}. Pass exactly one source.",
  "For a person's current avatar pass avatarOfSequence, not telegramMessageId: the #N of any of their messages in this chat, with the scope of the chat (personal or family), {\"avatarOfSequence\":\"53247\",\"scope\":\"personal\",\"question\":\"Опиши внешность, если виден человек\"}; it is fetched fresh and never saved.",
  "Your own avatar is {\"avatarOfSequence\":\"self\",…}: look before you describe or draw yourself; savedPath of the result is its file.",
  "Result: analysis, the actual path and scope. avatar=missing means the person has no avatar or hides it from bots.",
  "Error: fix the source or the question only if retryable=true.",
].join(" ");

export default defineTool({
  // Repeating it after a crash is safe: it reads, and its one file, the agent's own avatar, is written over with the same picture.
  replaySafe: true,
  description: TOOL_DESCRIPTION,
  inputSchema: inspectWorkspaceImageSchema,
  async execute(input, ctx) {
    const payload = requireImageInput(requireInputRecord(input, "inspect_workspace_image", INPUT_ERROR_CODE));
    return await inspectWorkspaceImage(requireWorkspaceAuthorization(ctx), {
      ...payload,
      abortSignal: ctx.abortSignal,
    });
  },
});
