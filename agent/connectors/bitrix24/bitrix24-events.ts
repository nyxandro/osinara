/**
 * The minute task `bitrix24-events`: what happened to the bot in Bitrix24 (#597).
 *
 * Exports:
 * - `readEventPage`: what one page of events means for the chats, with events of unknown or broken shape left out.
 * - `createBitrix24Events`: the task over an injected client and storage, for tests.
 * - `bitrix24EventsSchedule`: the task over Bitrix and PostgreSQL, as the core runs it.
 *
 * Key constructs:
 * - Bitrix has no "my chats" method for a bot: a chat becomes known from the bot being added to it
 *   (`ONIMBOTV2JOINCHAT`) or from a message in it (`ONIMBOTV2MESSAGEADD`). A message's text is never kept, only its
 *   number, where reading starts.
 * - Bitrix keeps events 24 hours and deletes those below the offset it is given. The offset is stored together with
 *   the page's changes; a page that failed to store comes again, and applying it twice changes nothing.
 * - Bitrix's refusal ends the connection's cycle normally: its code stays for `status` and the log line counts toward
 *   the alert. A failure of ours propagates, so the core reports no heartbeat for the minute.
 */
import { z } from "zod";

import type { ConnectorSchedule } from "../host/contract.js";
import { connectorLog } from "../host/log.js";
import { openConnectorSecret } from "../host/secrets.js";
import { isAppError } from "../host/tools.js";
import { type Bitrix24Client, type Bitrix24Event, bitrix24Client } from "./bitrix24-client.js";
import { type Bitrix24Connection, bitrix24Repository } from "./bitrix24-repository.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const CONNECTOR = BITRIX24_DECLARATION.name;
const PAGE_SIZE = 100;
// Ten pages a minute keep a cycle within its minute at two calls a second; a longer queue continues next minute.
const PAGES_PER_CYCLE = 10;
const TITLE_MAX = 1000;
const GROUP_CHAT = /^chat[1-9][0-9]*$/u;

const log = connectorLog(CONNECTOR);

const chatName = z.string().trim().min(1).transform((name) => name.slice(0, TITLE_MAX));
const JOINED = z.object({ chat: z.object({ name: chatName }), dialogId: z.string() });
const MESSAGE = z.object({ chat: z.object({ dialogId: z.string(), name: chatName }), message: z.object({ id: z.number().int().positive() }) });

export interface EventPageChanges {
  readonly joined: { dialogId: string; title: string }[];
  readonly messages: { dialogId: string; lastMessageId: number; title: string }[];
}

export function readEventPage(events: readonly Bitrix24Event[]): EventPageChanges {
  const joined = new Map<string, string>();
  const messages = new Map<string, { lastMessageId: number; title: string }>();
  for (const event of events) {
    if (event.type !== "ONIMBOTV2JOINCHAT" && event.type !== "ONIMBOTV2MESSAGEADD") continue;
    const parsed = event.type === "ONIMBOTV2JOINCHAT"
      ? JOINED.safeParse(event.data)
      : MESSAGE.safeParse(event.data);
    if (!parsed.success) {
      // One broken event must not hold the queue: it is skipped, and the line says which.
      log.warn("AGENT_BITRIX24_EVENT_INVALID", { eventId: event.eventId, type: event.type });
      continue;
    }
    if ("message" in parsed.data) {
      const { chat, message } = parsed.data;
      // A private dialogue with a person is not a chat a group can be linked to.
      if (!GROUP_CHAT.test(chat.dialogId)) continue;
      const known = messages.get(chat.dialogId);
      messages.set(chat.dialogId, { lastMessageId: Math.max(known?.lastMessageId ?? 0, message.id), title: chat.name });
    } else if (GROUP_CHAT.test(parsed.data.dialogId)) {
      joined.set(parsed.data.dialogId, parsed.data.chat.name);
    }
  }
  return {
    joined: [...joined].map(([dialogId, title]) => ({ dialogId, title })),
    messages: [...messages].map(([dialogId, chat]) => ({ dialogId, ...chat })),
  };
}

interface Dependencies {
  client: Pick<Bitrix24Client, "events">;
  now(): Date;
  repository: Pick<typeof bitrix24Repository, "activeConnections" | "applyEvents" | "recordPollFailure">;
}

export function createBitrix24Events(dependencies: Dependencies) {
  const { client, repository } = dependencies;

  async function poll(connection: Bitrix24Connection): Promise<void> {
    const webhook = { host: connection.portalHost, token: openConnectorSecret(CONNECTOR, connection.webhookToken), userId: connection.webhookUserId };
    // An active connection has its bot's id: the table's check holds it.
    const bot = { id: connection.botId!, token: openConnectorSecret(CONNECTOR, connection.botToken) };
    let offset = connection.eventOffset;
    for (let page = 0; page < PAGES_PER_CYCLE; page += 1) {
      let answer: Awaited<ReturnType<Bitrix24Client["events"]>>;
      try {
        answer = await client.events(webhook, bot, { limit: PAGE_SIZE, offset });
      } catch (error) {
        if (!isAppError(error) || !error.code.startsWith("AGENT_BITRIX24_")) throw error;
        await repository.recordPollFailure(connection.id, error.code);
        log.warn("AGENT_BITRIX24_POLL_FAILED", { connectionId: connection.id, errorCode: error.code });
        return;
      }
      const stored = await repository.applyEvents(connection.id, {
        ...readEventPage(answer.events),
        nextOffset: answer.nextOffset,
        polledAt: dependencies.now(),
      });
      // Disconnected meanwhile: nothing more to read for it.
      if (!stored || !answer.hasMore) return;
      offset = answer.nextOffset;
    }
  }

  return {
    async run(): Promise<{ connections: number }> {
      const connections = await repository.activeConnections();
      // In turn: a family has one portal, and the client paces each portal on its own.
      for (const connection of connections) await poll(connection);
      return { connections: connections.length };
    },
  };
}

export function bitrix24EventsSchedule(): ConnectorSchedule {
  const events = createBitrix24Events({ client: bitrix24Client, now: () => new Date(), repository: bitrix24Repository });
  return { cron: "* * * * *", name: "bitrix24-events", run: () => events.run() };
}
