/**
 * The webhook and the bot of a stored connection, opened for a call (#597).
 *
 * Exports:
 * - `webhookOf`: the connection's webhook with its token opened.
 * - `botOf`: the connection's registered bot with its token opened; a connection without a bot is a caller's bug.
 *
 * The tokens are stored sealed and opened only right before a call: they never go to a log or a result.
 */
import { openConnectorSecret } from "../host/secrets.js";
import type { Bitrix24Bot, Bitrix24Webhook } from "./bitrix24-client.js";
import type { Bitrix24Connection } from "./bitrix24-repository.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const CONNECTOR = BITRIX24_DECLARATION.name;

export function webhookOf(connection: Bitrix24Connection): Bitrix24Webhook {
  return { host: connection.portalHost, token: openConnectorSecret(CONNECTOR, connection.webhookToken), userId: connection.webhookUserId };
}

export function botOf(connection: Bitrix24Connection): Bitrix24Bot {
  if (connection.botId === null) throw new Error("AGENT_BITRIX24_BOT_UNREGISTERED: the connection has no registered bot");
  return { id: connection.botId, token: openConnectorSecret(CONNECTOR, connection.botToken) };
}
