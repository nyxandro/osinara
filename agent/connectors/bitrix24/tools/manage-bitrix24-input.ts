/**
 * The input of `manage_bitrix24` (#597), shared by the tool and its confirmation card.
 *
 * Exports:
 * - `manageBitrix24Input`: every action with exactly its own fields, shown to the model as one flat object.
 * - `ManageBitrix24Input`, `Bitrix24LinkInput`: the parsed input and its `link` variant.
 *
 * Key constructs:
 * - `link` carries the titles of the group and the chat next to their ids: the card is built from the input alone,
 *   and the link is made only when both titles match the stored ones, so the button shows what is linked.
 */
import { z } from "zod";

import { flatActionInput } from "../../../runtime/tools/flat-action-input.js";

const TITLE_MAX_LENGTH = 1000;
const QUERY_MAX_LENGTH = 200;

const telegramChatId = z.string().regex(/^-?[1-9]\d{0,19}$/u)
  .describe("The group's exact telegramChatId from the status of the groups section of owner_settings");
const canRead = z.boolean().describe("The group's members see what is written in the chat");
const canWrite = z.boolean().describe("The group's members may ask to write to the chat, its automations upload there");

export const manageBitrix24Input = flatActionInput(z.discriminatedUnion("action", [
  z.object({ action: z.literal("status") }).strict(),
  z.object({ action: z.literal("connect") }).strict(),
  z.object({ action: z.literal("disconnect") }).strict(),
  z.object({
    action: z.literal("list_chats"),
    query: z.string().trim().min(1).max(QUERY_MAX_LENGTH).optional()
      .describe("A part of the chat's title, or its number like chat123; without it, every chat the bot is in"),
  }).strict(),
  z.object({
    action: z.literal("link"),
    canRead,
    canWrite,
    chat: z.string().regex(/^chat[1-9]\d{0,17}$/u).describe("The chat's number from list_chats, like chat123"),
    chatTitle: z.string().trim().min(1).max(TITLE_MAX_LENGTH).describe("The chat's title exactly as list_chats returned it"),
    groupTitle: z.string().trim().min(1).max(TITLE_MAX_LENGTH)
      .describe("The group's title exactly as the status of the groups section of owner_settings returned it"),
    telegramChatId,
  }).strict(),
  z.object({ action: z.literal("update_rights"), canRead, canWrite, telegramChatId }).strict(),
  z.object({ action: z.literal("unlink"), telegramChatId }).strict(),
]));

export type ManageBitrix24Input = z.infer<typeof manageBitrix24Input>;
export type Bitrix24LinkInput = Extract<ManageBitrix24Input, { action: "link" }>;
