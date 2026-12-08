/**
 * The Bitrix24 connector's declaration (#597): data the core reads without running its code.
 *
 * Export:
 * - `BITRIX24_DECLARATION`: the family's Bitrix24 portal with the agent's bot, the chats it was added to and the
 *   links from external Telegram groups to those chats.
 *
 * The webhook pattern, the owner's prompt line and the closing sentences of its cards come with the code that
 * takes the webhook, the tools and the cards: the loader refuses a pattern without a capture and a card for a
 * tool the connector does not have.
 */
import { defineConnector } from "../host/contract.js";

export const BITRIX24_DECLARATION = defineConnector({
  approvalConsequences: [],
  infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
  name: "bitrix24",
  noticeKinds: ["bitrix24_connection"],
  promptLines: {},
  routePaths: [],
  secretPatterns: [],
  tables: ["bitrix24_connections", "bitrix24_chats", "bitrix24_links"],
  title: "Битрикс24",
});
