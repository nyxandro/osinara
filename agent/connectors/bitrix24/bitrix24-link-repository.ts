/**
 * The chats the bot is in and the links of Telegram groups to them (#597).
 *
 * Exports:
 * - `Bitrix24Chat`, `Bitrix24Link`: rows as the connector reads them.
 * - `bitrix24LinkRepository`: chats by number and by connection, the links with their rights, and the outcome of
 *   the last write to a chat.
 *
 * Key constructs:
 * - That a link's group, chat and connection belong to one family is checked by the database's foreign keys.
 * - Every change of a link is written to the audit log in the same transaction: a link opens a chat of the
 *   company to a group with outsiders.
 */
import { recordAuditEvent } from "../host/access.js";
import { connectorDatabase, type PoolClient } from "../host/database.js";
import { storedInteger } from "./bitrix24-repository.js";

export interface Bitrix24Chat {
  readonly botMissingSince: Date | null;
  readonly connectionId: string;
  readonly dialogId: string;
  readonly id: string;
  readonly joinedAt: Date;
  readonly lastMessageId: number;
  readonly title: string;
}

export interface Bitrix24Link {
  readonly canRead: boolean;
  readonly canWrite: boolean;
  readonly chatId: string;
  readonly connectionId: string;
  readonly familyId: string;
  readonly groupId: string;
  readonly id: string;
  readonly lastWriteAt: Date | null;
  readonly lastWriteErrorCode: string | null;
}

interface ChatRow {
  bot_missing_since: Date | null;
  connection_id: string;
  dialog_id: string;
  id: string;
  joined_at: Date;
  last_message_id: string;
  title: string;
}

interface LinkRow {
  can_read: boolean;
  can_write: boolean;
  chat_id: string;
  connection_id: string;
  family_id: string;
  group_id: string;
  id: string;
  last_write_at: Date | null;
  last_write_error_code: string | null;
}

const PROVIDER = "bitrix24";

function chatOf(row: ChatRow): Bitrix24Chat {
  return {
    botMissingSince: row.bot_missing_since,
    connectionId: row.connection_id,
    dialogId: row.dialog_id,
    id: row.id,
    joinedAt: row.joined_at,
    lastMessageId: storedInteger(row.last_message_id, "last_message_id"),
    title: row.title,
  };
}

function linkOf(row: LinkRow): Bitrix24Link {
  return {
    canRead: row.can_read,
    canWrite: row.can_write,
    chatId: row.chat_id,
    connectionId: row.connection_id,
    familyId: row.family_id,
    groupId: row.group_id,
    id: row.id,
    lastWriteAt: row.last_write_at,
    lastWriteErrorCode: row.last_write_error_code,
  };
}

export const bitrix24LinkRepository = {
  /** A chat the bot was added to; the same chat again only takes its current title. */
  async saveChat(input: { connectionId: string; dialogId: string; title: string }): Promise<Bitrix24Chat> {
    const saved = await connectorDatabase().query<ChatRow>(
      `INSERT INTO bitrix24_chats (connection_id, dialog_id, title)
       VALUES ($1, $2, $3)
       ON CONFLICT (connection_id, dialog_id) DO UPDATE SET title = EXCLUDED.title, bot_missing_since = NULL
       RETURNING *`,
      [input.connectionId, input.dialogId, input.title],
    );
    return chatOf(saved.rows[0]!);
  },

  async chat(connectionId: string, dialogId: string): Promise<Bitrix24Chat | null> {
    const found = await connectorDatabase().query<ChatRow>(
      "SELECT * FROM bitrix24_chats WHERE connection_id = $1 AND dialog_id = $2",
      [connectionId, dialogId],
    );
    return found.rows[0] === undefined ? null : chatOf(found.rows[0]);
  },

  async chatById(id: string): Promise<Bitrix24Chat | null> {
    const found = await connectorDatabase().query<ChatRow>("SELECT * FROM bitrix24_chats WHERE id = $1", [id]);
    return found.rows[0] === undefined ? null : chatOf(found.rows[0]);
  },

  /** Bitrix does not tell when the bot leaves a chat: a refusal marks it, a delivered write clears the mark. */
  async setBotMissing(chatId: string, missing: boolean): Promise<void> {
    await connectorDatabase().query(
      "UPDATE bitrix24_chats SET bot_missing_since = CASE WHEN $2 THEN COALESCE(bot_missing_since, now()) END WHERE id = $1",
      [chatId, missing],
    );
  },

  /** The outcome of the link's last write: when something was delivered, and the code of a refusal, if any. */
  async recordWrite(linkId: string, outcome: { delivered: boolean; errorCode: string | null }): Promise<void> {
    await connectorDatabase().query(
      `UPDATE bitrix24_links SET last_write_at = CASE WHEN $2 THEN now() ELSE last_write_at END, last_write_error_code = $3
       WHERE id = $1`,
      [linkId, outcome.delivered, outcome.errorCode],
    );
  },

  async chats(connectionId: string): Promise<Bitrix24Chat[]> {
    const found = await connectorDatabase().query<ChatRow>(
      "SELECT * FROM bitrix24_chats WHERE connection_id = $1 ORDER BY title, dialog_id",
      [connectionId],
    );
    return found.rows.map(chatOf);
  },

  async links(connectionId: string): Promise<Bitrix24Link[]> {
    const found = await connectorDatabase().query<LinkRow>(
      "SELECT * FROM bitrix24_links WHERE connection_id = $1 ORDER BY created_at, id",
      [connectionId],
    );
    return found.rows.map(linkOf);
  },

  async linkOfGroup(groupId: string, db: Pick<PoolClient, "query"> = connectorDatabase()): Promise<Bitrix24Link | null> {
    const found = await db.query<LinkRow>("SELECT * FROM bitrix24_links WHERE group_id = $1", [groupId]);
    return found.rows[0] === undefined ? null : linkOf(found.rows[0]);
  },

  /** Links the group with the chat; a link the group had before is replaced. */
  async saveLink(tx: PoolClient, input: {
    canRead: boolean;
    canWrite: boolean;
    chatId: string;
    connectionId: string;
    createdBy: string;
    familyId: string;
    groupId: string;
  }): Promise<Bitrix24Link> {
    const saved = await tx.query<LinkRow>(
      `INSERT INTO bitrix24_links (connection_id, family_id, group_id, chat_id, can_read, can_write, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (group_id) DO UPDATE
         SET connection_id = EXCLUDED.connection_id, family_id = EXCLUDED.family_id, chat_id = EXCLUDED.chat_id,
             can_read = EXCLUDED.can_read, can_write = EXCLUDED.can_write, created_by = EXCLUDED.created_by,
             last_write_at = CASE WHEN bitrix24_links.chat_id = EXCLUDED.chat_id THEN bitrix24_links.last_write_at END,
             last_write_error_code = CASE WHEN bitrix24_links.chat_id = EXCLUDED.chat_id
               THEN bitrix24_links.last_write_error_code END,
             updated_at = now()
       RETURNING *`,
      [input.connectionId, input.familyId, input.groupId, input.chatId, input.canRead, input.canWrite, input.createdBy],
    );
    const link = linkOf(saved.rows[0]!);
    await recordAuditEvent(tx, {
      actorUserId: input.createdBy,
      eventType: "integration.group_linked",
      familyId: input.familyId,
      metadata: { canRead: link.canRead, canWrite: link.canWrite, chatId: link.chatId, groupId: link.groupId, provider: PROVIDER },
      subjectId: link.id,
    });
    return link;
  },

  /** Narrows or keeps the rights of the group's link; null when the group has none. */
  async setRights(tx: PoolClient, input: { actorUserId: string; canRead: boolean; canWrite: boolean; groupId: string }): Promise<Bitrix24Link | null> {
    const updated = await tx.query<LinkRow>(
      "UPDATE bitrix24_links SET can_read = $2, can_write = $3, updated_at = now() WHERE group_id = $1 RETURNING *",
      [input.groupId, input.canRead, input.canWrite],
    );
    if (updated.rows[0] === undefined) return null;
    const link = linkOf(updated.rows[0]);
    await recordAuditEvent(tx, {
      actorUserId: input.actorUserId,
      eventType: "integration.group_rights_changed",
      familyId: link.familyId,
      metadata: { canRead: link.canRead, canWrite: link.canWrite, groupId: link.groupId, provider: PROVIDER },
      subjectId: link.id,
    });
    return link;
  },

  /** Removes the group's link; null when it had none. */
  async removeLink(tx: PoolClient, input: { actorUserId: string; groupId: string }): Promise<Bitrix24Link | null> {
    const removed = await tx.query<LinkRow>("DELETE FROM bitrix24_links WHERE group_id = $1 RETURNING *", [input.groupId]);
    if (removed.rows[0] === undefined) return null;
    const link = linkOf(removed.rows[0]);
    await recordAuditEvent(tx, {
      actorUserId: input.actorUserId,
      eventType: "integration.group_unlinked",
      familyId: link.familyId,
      metadata: { chatId: link.chatId, groupId: link.groupId, provider: PROVIDER },
      subjectId: link.id,
    });
    return link;
  },
};
