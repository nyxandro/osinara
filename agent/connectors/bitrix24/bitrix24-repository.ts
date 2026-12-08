/**
 * The Bitrix24 connector's tables (#597).
 *
 * Exports:
 * - `Bitrix24Connection`, `Bitrix24Chat`, `Bitrix24Link`: rows as the connector reads them; secrets stay sealed.
 * - `bitrix24Repository`: the family's portal and its bot, the chats the bot is in, the groups' links.
 *
 * Changes of the connection itself take the transaction of the connector's lock on the family (`tx`), so a webhook,
 * a retry and a disconnect of one family never interleave.
 *
 * Key constructs:
 * - The webhook token and the bot token are sealed here, bound to the connector's name, and opened only where a
 *   call to Bitrix is built.
 * - A new webhook of the same portal keeps the bot's code and token, so registering again finds the same bot with
 *   its chats and links; a webhook of another portal replaces the connection with everything under it.
 * - That a link's group, chat and connection belong to one family is checked by the database's foreign keys.
 */
import { randomBytes } from "node:crypto";

import { connectorDatabase, type PoolClient, withTransaction } from "../host/database.js";
import { type SealedSecret, sealConnectorSecret } from "../host/secrets.js";
import { AppError } from "../host/tools.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const CONNECTOR = BITRIX24_DECLARATION.name;
// The bot's code on the portal: registering it again with the same code and token returns the same bot.
const BOT_CODE = "osinara";
// Only a supervisor bot may read chats, and a bot's type cannot change after registration (F2).
const BOT_TYPE = "supervisor";
// 40 hex characters: Bitrix24 takes a longer token at registration but not when the token is changed later.
const BOT_TOKEN_BYTES = 20;

export type Bitrix24ConnectionStatus = "active" | "registering" | "rejected";

export interface Bitrix24Connection {
  readonly botCode: string;
  readonly botId: number | null;
  readonly botToken: SealedSecret;
  readonly botType: typeof BOT_TYPE;
  readonly eventOffset: number;
  readonly familyId: string;
  readonly id: string;
  readonly lastPollAt: Date | null;
  readonly lastPollErrorCode: string | null;
  readonly portalHost: string;
  readonly status: Bitrix24ConnectionStatus;
  /** The private message the webhook came in, `chat:message`. */
  readonly webhookMessage: string;
  readonly webhookToken: SealedSecret;
  readonly webhookUserId: number;
}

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

interface ConnectionRow {
  bot_code: string;
  bot_id: string | null;
  bot_token: SealedSecret;
  bot_type: typeof BOT_TYPE;
  event_offset: string;
  family_id: string;
  id: string;
  last_poll_at: Date | null;
  last_poll_error_code: string | null;
  portal_host: string;
  status: Bitrix24ConnectionStatus;
  webhook_message: string;
  webhook_token: SealedSecret;
  webhook_user_id: string;
}

type Queryable = Pick<PoolClient, "query">;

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

// PostgreSQL returns bigint as text; every stored number here is a Bitrix id or offset within 2^53.
function integer(value: string, field: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new AppError("AGENT_BITRIX24_STORED_VALUE_INVALID", `Сохранённое значение ${field} подключения Битрикс24 повреждено`);
  }
  return parsed;
}

function connectionOf(row: ConnectionRow): Bitrix24Connection {
  return {
    botCode: row.bot_code,
    botId: row.bot_id === null ? null : integer(row.bot_id, "bot_id"),
    botToken: row.bot_token,
    botType: row.bot_type,
    eventOffset: integer(row.event_offset, "event_offset"),
    familyId: row.family_id,
    id: row.id,
    lastPollAt: row.last_poll_at,
    lastPollErrorCode: row.last_poll_error_code,
    portalHost: row.portal_host,
    status: row.status,
    webhookMessage: row.webhook_message,
    webhookToken: row.webhook_token,
    webhookUserId: integer(row.webhook_user_id, "webhook_user_id"),
  };
}

function chatOf(row: ChatRow): Bitrix24Chat {
  return {
    botMissingSince: row.bot_missing_since,
    connectionId: row.connection_id,
    dialogId: row.dialog_id,
    id: row.id,
    joinedAt: row.joined_at,
    lastMessageId: integer(row.last_message_id, "last_message_id"),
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

function sealed(value: string): string {
  return JSON.stringify(sealConnectorSecret(CONNECTOR, value));
}

function connectionGone(): AppError {
  return new AppError(
    "AGENT_BITRIX24_NOT_CONNECTED",
    "Битрикс24 не подключён. Подключить его может владелец в личном чате с ботом.",
  );
}

interface WebhookInput {
  readonly webhookMessage: string;
  readonly webhookToken: string;
  readonly webhookUserId: number;
}

async function renewWebhook(tx: Queryable, id: string, input: WebhookInput) {
  const renewed = await tx.query<ConnectionRow>(
    `UPDATE bitrix24_connections
        SET webhook_user_id = $2, webhook_token = $3::jsonb, webhook_message = $4, status = 'registering', updated_at = now()
      WHERE id = $1
      RETURNING *`,
    [id, input.webhookUserId, sealed(input.webhookToken), input.webhookMessage],
  );
  return connectionOf(renewed.rows[0]!);
}

export const bitrix24Repository = {
  /**
   * Stores a webhook the owner sent and leaves the connection waiting for the bot's registration. A webhook of
   * another portal replaces the connection; `replacedPortal` names the portal it had.
   */
  async beginRegistration(tx: Queryable, input: WebhookInput & { createdBy: string; familyId: string; portalHost: string }): Promise<{
    connection: Bitrix24Connection;
    replacedPortal: string | null;
    /** The same portal was connected before: its bot, chats and links stay. */
    renewed: boolean;
  }> {
    const current = await tx.query<{ id: string; portal_host: string }>(
      "SELECT id, portal_host FROM bitrix24_connections WHERE family_id = $1 FOR UPDATE",
      [input.familyId],
    );
    const existing = current.rows[0];
    if (existing?.portal_host === input.portalHost) {
      return { connection: await renewWebhook(tx, existing.id, input), replacedPortal: null, renewed: true };
    }
    if (existing !== undefined) await tx.query("DELETE FROM bitrix24_connections WHERE id = $1", [existing.id]);
    const inserted = await tx.query<ConnectionRow>(
      `INSERT INTO bitrix24_connections
         (family_id, portal_host, webhook_user_id, webhook_token, webhook_message, bot_code, bot_token, bot_type, status, created_by)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, 'registering', $9)
       RETURNING *`,
      [
        input.familyId,
        input.portalHost,
        input.webhookUserId,
        sealed(input.webhookToken),
        input.webhookMessage,
        BOT_CODE,
        sealed(randomBytes(BOT_TOKEN_BYTES).toString("hex")),
        BOT_TYPE,
        input.createdBy,
      ],
    );
    return { connection: connectionOf(inserted.rows[0]!), replacedPortal: existing?.portal_host ?? null, renewed: false };
  },

  /**
   * The portal answered the registration with the bot's id. Another id than before means the old bot is gone:
   * its chats are marked as missing the bot, and `chatsToReAdd` names them.
   */
  async completeRegistration(tx: Queryable, input: { botId: number; connectionId: string }): Promise<{
    chatsToReAdd: string[];
    connection: Bitrix24Connection;
  }> {
    const before = await tx.query<{ bot_id: string | null }>(
      "SELECT bot_id FROM bitrix24_connections WHERE id = $1 FOR UPDATE",
      [input.connectionId],
    );
    if (before.rows[0] === undefined) throw connectionGone();
    const previous = before.rows[0].bot_id;
    const updated = await tx.query<ConnectionRow>(
      `UPDATE bitrix24_connections SET bot_id = $2, status = 'active', updated_at = now()
        WHERE id = $1
        RETURNING *`,
      [input.connectionId, input.botId],
    );
    if (previous === null || integer(previous, "bot_id") === input.botId) {
      return { chatsToReAdd: [], connection: connectionOf(updated.rows[0]!) };
    }
    const missing = await tx.query<{ title: string }>(
      `UPDATE bitrix24_chats SET bot_missing_since = COALESCE(bot_missing_since, now())
        WHERE connection_id = $1
        RETURNING title`,
      [input.connectionId],
    );
    return { chatsToReAdd: missing.rows.map((row) => row.title).sort(), connection: connectionOf(updated.rows[0]!) };
  },

  /** The stored webhook was refused: the connection waits for a new one. */
  async markRejected(tx: Queryable, connectionId: string): Promise<void> {
    await tx.query("UPDATE bitrix24_connections SET status = 'rejected', updated_at = now() WHERE id = $1", [connectionId]);
  },

  /** Removes the connection with its chats and links. */
  async remove(tx: Queryable, connectionId: string): Promise<void> {
    await tx.query("DELETE FROM bitrix24_connections WHERE id = $1", [connectionId]);
  },

  /** Every connection whose bot is registered: the ones the minute task polls. */
  async activeConnections(): Promise<Bitrix24Connection[]> {
    const found = await connectorDatabase().query<ConnectionRow>(
      "SELECT * FROM bitrix24_connections WHERE status = 'active' ORDER BY created_at, id",
    );
    return found.rows.map(connectionOf);
  },

  /**
   * What one page of events changed, with the offset that confirms it, in one transaction: a failure keeps the
   * old offset, and Bitrix gives the same events again. A chat the bot joined loses its "bot missing" mark; a
   * message only moves the chat's last message number. False when the connection is gone meanwhile.
   */
  async applyEvents(connectionId: string, page: {
    joined: readonly { dialogId: string; title: string }[];
    messages: readonly { dialogId: string; lastMessageId: number; title: string }[];
    nextOffset: number;
    polledAt: Date;
  }): Promise<boolean> {
    return await withTransaction(async (tx) => {
      const current = await tx.query("SELECT 1 FROM bitrix24_connections WHERE id = $1 FOR UPDATE", [connectionId]);
      if (current.rowCount === 0) return false;
      for (const chat of page.joined) {
        await tx.query(
          `INSERT INTO bitrix24_chats (connection_id, dialog_id, title)
           VALUES ($1, $2, $3)
           ON CONFLICT (connection_id, dialog_id) DO UPDATE SET title = EXCLUDED.title, bot_missing_since = NULL`,
          [connectionId, chat.dialogId, chat.title],
        );
      }
      for (const chat of page.messages) {
        await tx.query(
          `INSERT INTO bitrix24_chats (connection_id, dialog_id, title, last_message_id)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (connection_id, dialog_id) DO UPDATE
             SET title = EXCLUDED.title, last_message_id = GREATEST(bitrix24_chats.last_message_id, EXCLUDED.last_message_id)`,
          [connectionId, chat.dialogId, chat.title, chat.lastMessageId],
        );
      }
      await tx.query(
        `UPDATE bitrix24_connections
            SET event_offset = $2, last_poll_at = $3, last_poll_error_code = NULL, updated_at = now()
          WHERE id = $1`,
        [connectionId, page.nextOffset, page.polledAt],
      );
      return true;
    });
  },

  /** Bitrix refused a poll: the code stays for `status` until the next poll succeeds. */
  async recordPollFailure(connectionId: string, errorCode: string): Promise<void> {
    await connectorDatabase().query(
      "UPDATE bitrix24_connections SET last_poll_error_code = $2, updated_at = now() WHERE id = $1",
      [connectionId, errorCode],
    );
  },

  async connection(familyId: string, db: Queryable = connectorDatabase()): Promise<Bitrix24Connection | null> {
    const found = await db.query<ConnectionRow>(
      "SELECT * FROM bitrix24_connections WHERE family_id = $1",
      [familyId],
    );
    return found.rows[0] === undefined ? null : connectionOf(found.rows[0]);
  },

  /** A chat the bot was added to; the same chat again only takes its current title. */
  async saveChat(input: { connectionId: string; dialogId: string; title: string }): Promise<Bitrix24Chat> {
    const saved = await connectorDatabase().query<ChatRow>(
      `INSERT INTO bitrix24_chats (connection_id, dialog_id, title)
       VALUES ($1, $2, $3)
       ON CONFLICT (connection_id, dialog_id) DO UPDATE SET title = EXCLUDED.title
       RETURNING *`,
      [input.connectionId, input.dialogId, input.title],
    );
    return chatOf(saved.rows[0]!);
  },

  /** Links the group with the chat; a link the group had before is replaced. */
  async saveLink(input: {
    canRead: boolean;
    canWrite: boolean;
    chatId: string;
    connectionId: string;
    createdBy: string;
    familyId: string;
    groupId: string;
  }): Promise<Bitrix24Link> {
    const saved = await connectorDatabase().query<LinkRow>(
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
    return linkOf(saved.rows[0]!);
  },

  async linkOfGroup(groupId: string): Promise<Bitrix24Link | null> {
    const found = await connectorDatabase().query<LinkRow>("SELECT * FROM bitrix24_links WHERE group_id = $1", [groupId]);
    return found.rows[0] === undefined ? null : linkOf(found.rows[0]);
  },
};
