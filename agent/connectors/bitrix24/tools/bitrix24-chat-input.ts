/**
 * The input of `bitrix24_chat` (#597) in its two variants.
 *
 * Exports:
 * - `Bitrix24ChatAction`, `Bitrix24ChatCall`: the actions and one call of any variant.
 * - `chatInputSchema`: the schema of the given actions — with `chat` and a workspace `scope` for the owner, without
 *   them for a group, whose chat is its link's — shown to the model as one flat object.
 * - `BITRIX24_TEXT_MAX_LENGTH`, `BITRIX24_READ_LIMIT_MAX`: Bitrix's limits the input keeps.
 */
import { z } from "zod";

import { flatActionInput } from "../../../runtime/tools/flat-action-input.js";

export const BITRIX24_TEXT_MAX_LENGTH = 20_000;
// getContext returns at most 50 messages on each side of the one it is given.
export const BITRIX24_READ_LIMIT_MAX = 50;
const PATH_MAX_LENGTH = 512;

export type Bitrix24ChatAction = "read" | "send" | "status" | "upload";

export type Bitrix24ChatCall =
  | { readonly action: "read"; readonly before?: number; readonly chat?: string; readonly limit?: number }
  | { readonly action: "send"; readonly chat?: string; readonly removeAfterSend?: string; readonly replyTo?: number; readonly text: string }
  | { readonly action: "status"; readonly chat?: string }
  | {
      readonly action: "upload";
      readonly chat?: string;
      readonly path: string;
      readonly removeAfterUpload?: boolean;
      readonly scope?: "family" | "personal";
      readonly text?: string;
    };

const messageNumber = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const text = z.string().trim().min(1).max(BITRIX24_TEXT_MAX_LENGTH);

function actionSchemas(owner: boolean) {
  const target = owner
    ? { chat: z.string().regex(/^chat[1-9]\d{0,17}$/u).describe("The chat's number from manage_bitrix24 list_chats, like chat123") }
    : {};
  const folder = owner
    ? "a path relative to the chosen scope's root, without the scope name"
    : "a path relative to the group's folder, e.g. archive/2026-12-07";
  return {
    read: z.object({
      action: z.literal("read"),
      ...target,
      before: messageNumber.optional().describe("nextBefore of the previous page; without it, the latest messages"),
      limit: z.number().int().min(1).max(BITRIX24_READ_LIMIT_MAX).optional().describe("How many messages, 50 by default"),
    }).strict(),
    send: z.object({
      action: z.literal("send"),
      ...target,
      ...(owner ? {} : {
        removeAfterSend: z.string().min(1).max(PATH_MAX_LENGTH).optional()
          .describe("A file or folder of the group's folder to delete once the message is in the chat: the last step of a daily archive"),
      }),
      replyTo: messageNumber.optional().describe("The number of a message in the same chat to answer"),
      text: text.describe("The message; a signature is added to it"),
    }).strict(),
    status: z.object({ action: z.literal("status"), ...target }).strict(),
    upload: z.object({
      action: z.literal("upload"),
      ...target,
      ...(owner ? { scope: z.enum(["personal", "family"]).describe("The workspace the path is in") } : {}),
      path: z.string().min(1).max(PATH_MAX_LENGTH).describe(`A file or a folder: ${folder}. A folder goes as a zip`),
      removeAfterUpload: z.boolean().optional().describe("Delete what was sent once every part is in the chat"),
      text: text.optional().describe("A caption for the file; a signature is added to it"),
    }).strict(),
  };
}

const OWNER_ACTIONS = actionSchemas(true);
const GROUP_ACTIONS = actionSchemas(false);

/** The schema of `actions`, in their order; the owner's names a chat, a group's does not. */
export function chatInputSchema(owner: boolean, actions: readonly Bitrix24ChatAction[]) {
  const schemas = owner ? OWNER_ACTIONS : GROUP_ACTIONS;
  const [first, ...rest] = actions.map((action) => schemas[action]);
  if (first === undefined) throw new Error("AGENT_BITRIX24_CHAT_ACTIONS_EMPTY: a variant of bitrix24_chat has no action");
  return flatActionInput(z.discriminatedUnion("action", [first, ...rest]));
}
