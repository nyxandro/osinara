/**
 * The Bitrix24 connector's declaration (#597): data the core reads without running its code.
 *
 * Exports:
 * - `BITRIX24_DECLARATION`: the family's Bitrix24 portal with the agent's bot, the chats it was added to and the
 *   links from external Telegram groups to those chats.
 * - `BITRIX24_WEBHOOK_PATTERN`: an incoming webhook's address, the secret the core keeps from the model.
 * - `BITRIX24_DISCONNECT_CONSEQUENCE`: the closing sentences of the disconnect card.
 *
 * The owner's prompt line comes with the service skill (step 9).
 */
import { defineConnector } from "../host/contract.js";
import { AGENT_DISPLAY_NAME } from "../host/identity.js";

/**
 * `https://{portal}/rest/{user}/{token}/`, anywhere in a message. Links to a task, a chat or a file of the portal
 * have no `/rest/{number}/{token}` and reach the model as they are. `http` is caught too: the secret is the same.
 */
export const BITRIX24_WEBHOOK_PATTERN =
  /https?:\/\/([a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?::\d{1,5})?)\/rest\/([1-9]\d{0,9})\/([a-z0-9]{8,64})(?![a-z0-9])/iu;

export const BITRIX24_DISCONNECT_CONSEQUENCE =
  `Бот «${AGENT_DISPLAY_NAME}» будет удалён из Битрикса и всех чатов, связи групп будут стёрты. Чтобы подключить снова, понадобится вебхук, а бота придётся добавить в чаты заново.`;

export const BITRIX24_DECLARATION = defineConnector({
  approvalConsequences: [BITRIX24_DISCONNECT_CONSEQUENCE],
  infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
  name: "bitrix24",
  noticeKinds: ["bitrix24_connection"],
  promptLines: {},
  routePaths: [],
  secretPatterns: [BITRIX24_WEBHOOK_PATTERN],
  tables: ["bitrix24_connections", "bitrix24_chats", "bitrix24_links"],
  title: "Битрикс24",
});
