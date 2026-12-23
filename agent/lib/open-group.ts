/**
 * Whether a chat is an open group: one where people outside the family read what the bot writes.
 *
 * Export:
 * - `isOpenGroupChat`: decided by the verified auth of the chat's turn.
 *
 * Key construct:
 * - The bot's own failures are never shown there (the owner's decision, 23.12.2026). So the family's
 *   group has to be proven: a group of any other or unknown kind counts as open.
 */
import type { SessionAuth } from "../runtime/context.js";

// Telegram gives every group and supergroup a negative chat id, and every person a positive one.
const GROUP_CHAT_ID_PREFIX = "-";

export function isOpenGroupChat(auth: SessionAuth, telegramChatId: string): boolean {
  if (!telegramChatId.startsWith(GROUP_CHAT_ID_PREFIX)) return false;
  return (auth.current ?? auth.initiator)?.attributes.groupType !== "family_private";
}
