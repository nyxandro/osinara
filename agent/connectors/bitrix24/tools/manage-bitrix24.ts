/**
 * `manage_bitrix24`: the owner's management of the family's Bitrix24 connection and its group links (#597).
 *
 * Exports:
 * - `createManageBitrix24`: the tool over injected caller, registration, links and storage, for tests.
 * - default: the tool over the connector's registration, links and storage.
 *
 * The tool shows only in the owner's private chat; each call checks the caller again. The webhook itself never
 * passes through the tool or the model: the owner sends it as a message, and the core hands it to the capture.
 * Changing the connection or a link needs a person in the conversation; a scenario only reads. Linking a group
 * and disconnecting wait for the owner's button; narrowing rights and unlinking take nothing away from the family
 * and run at once.
 */
import { type ConnectorCaller, connectorCaller, type TurnPresence, turnPresence } from "../../host/caller.js";
import { AppError, defineTool, type SessionContext } from "../../host/tools.js";
import { errorText } from "../bitrix24-capture.js";
import { bitrix24Links, notConnected } from "../bitrix24-links.js";
import { bitrix24Registration } from "../bitrix24-registration.js";
import { type Bitrix24Connection, bitrix24Repository } from "../bitrix24-repository.js";
import { bitrix24LinkConsequence } from "../connector.js";
import { type ManageBitrix24Input, manageBitrix24Input } from "./manage-bitrix24-input.js";

const READS = new Set<ManageBitrix24Input["action"]>(["list_chats", "status"]);

interface Dependencies {
  callerOf(ctx: Pick<SessionContext, "session">): Promise<ConnectorCaller>;
  links: Pick<typeof bitrix24Links, "findChats" | "link" | "overview" | "setRights" | "unlink">;
  presenceOf(session: SessionContext["session"]): TurnPresence;
  registration: Pick<typeof bitrix24Registration, "disconnect" | "retry">;
  repository: Pick<typeof bitrix24Repository, "connection">;
}

function changeNeedsOwner(): AppError {
  return new AppError(
    "AGENT_BITRIX24_CHANGE_NEEDS_OWNER",
    "Менять подключение Битрикс24 и связи можно только в живом разговоре с владельцем.",
    { isExpectedRefusal: true },
  );
}

function ownerOnly(): AppError {
  return new AppError(
    "AGENT_BITRIX24_OWNER_ONLY",
    "Управлять подключением Битрикс24 может только владелец в личном чате с ботом.",
    { isExpectedRefusal: true },
  );
}

const DESCRIPTION = [
  "The family's Bitrix24 connection and the links of external Telegram groups to Bitrix24 chats, owner only.",
  "The owner connects Bitrix24 by sending an incoming webhook address with the single right imbot as a message in this",
  "private chat: it is taken before you and never reaches you; a notice in the chat tells the outcome.",
  "{\"action\":\"status\"} — the portal, the bot, the last poll, the chats of the bot and the links with their rights.",
  "{\"action\":\"connect\"} — finishes a registration the portal did not answer, with the stored webhook; when nothing is",
  "stored or the webhook was refused, the answer says a webhook is needed.",
  "{\"action\":\"list_chats\",\"query\":\"...\"} — the chats the bot was added to; query is a part of the title or a number",
  "like chat123. When several match, ask the owner which one. A chat appears once someone adds the bot to it.",
  "{\"action\":\"link\",\"telegramChatId\":\"...\",\"groupTitle\":\"...\",\"chat\":\"chat123\",\"chatTitle\":\"...\",\"canRead\":true,",
  "\"canWrite\":true} — links an external group to a chat, replacing the group's previous link; take telegramChatId and",
  "groupTitle from the status of the groups section of owner_settings and chat and chatTitle from list_chats, exactly.",
  "canWrite — the group's members may ask to write to the chat and its automations upload there. canRead is false",
  "unless the owner asks for it explicitly: the group's members, outsiders among them, would see everything written in",
  "the chat. Waits for the owner's button.",
  "{\"action\":\"update_rights\",\"telegramChatId\":\"...\",\"canRead\":false,\"canWrite\":true} — only takes rights away;",
  "to add a right, link again. {\"action\":\"unlink\",\"telegramChatId\":\"...\"} — removes the group's link.",
  "{\"action\":\"disconnect\"} — only on an explicit request: removes the bot in Bitrix24 and every link; waits for the",
  "owner's button.",
].join(" ");

export function createManageBitrix24(dependencies: Dependencies) {
  async function owner(ctx: Pick<SessionContext, "session">): Promise<ConnectorCaller & { userId: string }> {
    const caller = await dependencies.callerOf(ctx);
    if (caller.role !== "owner" || caller.zone !== "private" || caller.userId === undefined) throw ownerOnly();
    return { ...caller, userId: caller.userId };
  }

  async function activeConnection(familyId: string): Promise<Bitrix24Connection> {
    const connection = await dependencies.repository.connection(familyId);
    if (connection === null || connection.status !== "active") throw notConnected();
    return connection;
  }

  async function status(familyId: string) {
    const connection = await dependencies.repository.connection(familyId);
    if (connection === null) return { connected: false as const };
    return {
      botRegistered: connection.botId !== null,
      connected: connection.status === "active",
      lastPollAt: connection.lastPollAt?.toISOString() ?? null,
      lastPollErrorCode: connection.lastPollErrorCode,
      portal: connection.portalHost,
      // registering — the portal did not answer the registration, `connect` repeats it; rejected — a new webhook is needed.
      state: connection.status,
      ...await dependencies.links.overview(connection),
    };
  }

  async function connect(familyId: string) {
    const outcome = await dependencies.registration.retry(familyId);
    if (outcome === null || outcome.kind === "webhook_needed") {
      return {
        connected: false,
        next: "Ask the owner to send a new incoming webhook address with the single right imbot in this private chat.",
      };
    }
    if (outcome.kind === "pending" || outcome.kind === "refused") throw outcome.error;
    return {
      connected: true,
      portal: outcome.portal,
      ...(outcome.kind === "connected" && outcome.chatsToReAdd.length > 0 ? { addBotAgainToChats: outcome.chatsToReAdd } : {}),
    };
  }

  async function disconnect(familyId: string) {
    const removed = await dependencies.registration.disconnect(familyId);
    if (removed === null) throw notConnected();
    if (removed.botLeft === null) return { botRemovedInBitrix: true, disconnected: true, portal: removed.portal };
    if (removed.botLeft.code === "AGENT_BITRIX24_BOT_STATE_UNKNOWN") {
      return { botRemovedInBitrix: null, disconnected: true, note: errorText(removed.botLeft), portal: removed.portal };
    }
    return {
      botRemovedInBitrix: false,
      disconnected: true,
      note: `Бот остался в Битриксе — удалите его там вручную. ${errorText(removed.botLeft)}`,
      portal: removed.portal,
    };
  }

  async function run(input: ManageBitrix24Input, caller: ConnectorCaller & { userId: string }) {
    const { familyId, userId } = caller;
    switch (input.action) {
      case "status":
        return await status(familyId);
      case "list_chats":
        return { chats: await dependencies.links.findChats(await activeConnection(familyId), input.query) };
      case "connect":
        return await connect(familyId);
      case "disconnect":
        return await disconnect(familyId);
      case "link":
        return await dependencies.links.link(await activeConnection(familyId), userId, input);
      case "update_rights":
        return await dependencies.links.setRights(familyId, userId, input);
      case "unlink":
        return await dependencies.links.unlink(familyId, userId, input.telegramChatId);
    }
  }

  return defineTool({
    approval({ session, toolInput }) {
      const parsed = manageBitrix24Input.safeParse(toolInput);
      // Invalid input never runs: the tool refuses it before acting.
      if (!parsed.success || READS.has(parsed.data.action)) return "not-applicable";
      if (dependencies.presenceOf(session) !== "live") return { reason: changeNeedsOwner().message, type: "denied" };
      if (parsed.data.action === "disconnect") return "user-approval";
      // A link with no right is refused by the tool, so there is nothing to confirm.
      if (parsed.data.action === "link" && bitrix24LinkConsequence(parsed.data) !== null) return "user-approval";
      return "not-applicable";
    },
    description: DESCRIPTION,
    inputSchema: manageBitrix24Input,
    async execute(input, ctx) {
      const caller = await owner(ctx);
      if (!READS.has(input.action) && caller.presence !== "live") throw changeNeedsOwner();
      return await run(input, caller);
    },
  });
}

export default createManageBitrix24({
  callerOf: (ctx) => connectorCaller(ctx),
  links: bitrix24Links,
  presenceOf: (session) => turnPresence(session),
  registration: bitrix24Registration,
  repository: bitrix24Repository,
});
