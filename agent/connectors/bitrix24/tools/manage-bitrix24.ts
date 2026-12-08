/**
 * `manage_bitrix24`: the owner's management of the family's Bitrix24 connection (#597).
 *
 * Exports:
 * - `createManageBitrix24`: the tool over injected caller, registration and storage, for tests.
 * - default: the tool over the connector's registration and storage.
 *
 * The tool shows only in the owner's private chat; each call checks the caller again. The webhook itself never
 * passes through the tool or the model: the owner sends it as a message, and the core hands it to the capture.
 * Changing the connection needs a person in the conversation; a scenario only reads its state. Disconnecting is
 * irreversible for the chats in Bitrix and waits for the owner's button.
 */
import { z } from "zod";

import { type ConnectorCaller, connectorCaller, type TurnPresence, turnPresence } from "../../host/caller.js";
import { AppError, defineTool, type SessionContext } from "../../host/tools.js";
import { errorText } from "../bitrix24-capture.js";
import { bitrix24Registration } from "../bitrix24-registration.js";
import { bitrix24Repository } from "../bitrix24-repository.js";

const inputSchema = z.object({ action: z.enum(["connect", "status", "disconnect"]) }).strict();

type Input = z.infer<typeof inputSchema>;

const CHANGES = new Set<Input["action"]>(["connect", "disconnect"]);

interface Dependencies {
  callerOf(ctx: Pick<SessionContext, "session">): Promise<ConnectorCaller>;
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

function notConnected(): AppError {
  return new AppError(
    "AGENT_BITRIX24_NOT_CONNECTED",
    "Битрикс24 не подключён. Подключить его может владелец в личном чате с ботом.",
    { isExpectedRefusal: true },
  );
}

const DESCRIPTION = [
  "The family's Bitrix24 connection, owner only. The owner connects Bitrix24 by sending an incoming webhook address with",
  "the single right imbot as a message in this private chat: it is taken before you and never reaches you; a notice in",
  "the chat tells the outcome. {\"action\":\"status\"} — the portal, whether the bot is registered and the last poll.",
  "{\"action\":\"connect\"} — finishes a registration the portal did not answer, with the stored webhook; when nothing is",
  "stored or the webhook was refused, the answer says a webhook is needed. {\"action\":\"disconnect\"} — only on an",
  "explicit request: removes the bot in Bitrix24 and every link of the groups; waits for the owner's button.",
].join(" ");

export function createManageBitrix24(dependencies: Dependencies) {
  async function owner(ctx: Pick<SessionContext, "session">): Promise<ConnectorCaller> {
    const caller = await dependencies.callerOf(ctx);
    if (caller.role !== "owner" || caller.zone !== "private") throw ownerOnly();
    return caller;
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
    if (outcome.kind === "repeat") throw new Error("AGENT_BITRIX24_RETRY_INVALID: a retry cannot repeat a message");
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
    return {
      botRemovedInBitrix: false,
      disconnected: true,
      note: `Бот остался в Битриксе — удалите его там вручную. ${errorText(removed.botLeft)}`,
      portal: removed.portal,
    };
  }

  return defineTool({
    approval({ session, toolInput }) {
      const action = toolInput?.action;
      if (action === undefined || !CHANGES.has(action)) return "not-applicable";
      if (dependencies.presenceOf(session) !== "live") return { reason: changeNeedsOwner().message, type: "denied" };
      return action === "disconnect" ? "user-approval" : "not-applicable";
    },
    description: DESCRIPTION,
    inputSchema,
    async execute(input, ctx) {
      const caller = await owner(ctx);
      if (CHANGES.has(input.action) && caller.presence !== "live") throw changeNeedsOwner();
      if (input.action === "status") return await status(caller.familyId);
      if (input.action === "connect") return await connect(caller.familyId);
      return await disconnect(caller.familyId);
    },
  });
}

export default createManageBitrix24({
  callerOf: (ctx) => connectorCaller(ctx),
  presenceOf: (session) => turnPresence(session),
  registration: bitrix24Registration,
  repository: bitrix24Repository,
});
