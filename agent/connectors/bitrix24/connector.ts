/**
 * The Bitrix24 connector's declaration (#597): data the core reads without running its code.
 *
 * Exports:
 * - `BITRIX24_DECLARATION`: the family's Bitrix24 portal with the agent's bot, the chats it was added to and the
 *   links from external Telegram groups to those chats.
 * - `BITRIX24_WEBHOOK_PATTERN`: an incoming webhook's address, the secret the core keeps from the model.
 * - `BITRIX24_DISCONNECT_CONSEQUENCE`: the closing sentences of the disconnect card.
 * - `bitrix24LinkConsequence`: the closing sentences of the card that links a group with a chat, by its rights.
 *
 * Only the owner reads the prompt line: a group learns its chat from `bitrix24_chat` alone.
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

const PROMPT_LINE =
  "- Bitrix24: `manage_bitrix24` connects the family's portal and links external groups with the chats of its bot; `bitrix24_chat` writes to and reads those chats. Load the service skill `bitrix24` first. The incoming webhook comes only as a message in this private chat: never ask for it anywhere else.";

// A group without the link has no Bitrix24 tool at all, and without this line it can only guess why.
const GROUP_PROMPT_LINE =
  "- Bitrix24: `bitrix24_chat` is among your tools only while the owner keeps this group linked with a Bitrix24 chat. Without it, say that the owner links the group with a chat in the private chat with you, and promise nothing else.";

const LINK_WRITE = "Участники группы смогут просить агента писать в этот чат, а автоматизации группы — выгружать туда переписку и файлы.";
const LINK_READ = "Участники группы увидят всё, что пишут в этом чате, включая архивы и сообщения из других связанных Telegram-групп.";
const LINK_REPLACES = "Если группа уже связана с другим чатом, та связь заменится.";

const LINK_CONSEQUENCES = {
  read: `${LINK_READ} ${LINK_REPLACES}`,
  readWrite: `${LINK_WRITE} ${LINK_READ} ${LINK_REPLACES}`,
  write: `${LINK_WRITE} ${LINK_REPLACES}`,
} as const;

/** Null for a link with no right at all: such a link is refused, not confirmed. */
export function bitrix24LinkConsequence(rights: { canRead: boolean; canWrite: boolean }): string | null {
  if (rights.canRead && rights.canWrite) return LINK_CONSEQUENCES.readWrite;
  if (rights.canRead) return LINK_CONSEQUENCES.read;
  if (rights.canWrite) return LINK_CONSEQUENCES.write;
  return null;
}

export const BITRIX24_DECLARATION = defineConnector({
  approvalConsequences: [BITRIX24_DISCONNECT_CONSEQUENCE, ...Object.values(LINK_CONSEQUENCES)],
  infra: { environment: [], nginxLocations: [], programs: [], volumes: [] },
  name: "bitrix24",
  noticeKinds: ["bitrix24_connection"],
  promptLines: { external_group: GROUP_PROMPT_LINE, owner: PROMPT_LINE },
  routePaths: [],
  secretPatterns: [BITRIX24_WEBHOOK_PATTERN],
  tables: ["bitrix24_connections", "bitrix24_chats", "bitrix24_links"],
  title: "Битрикс24",
});
