/**
 * Connecting the family's portal: the webhook's check, the bot's registration, a retry and the disconnect (#597).
 *
 * Exports:
 * - `Bitrix24Outcome`: what came of a webhook or a retry.
 * - `createBitrix24Registration`: the steps over an injected client and repository, for tests.
 * - `bitrix24Registration`: the same over Bitrix and PostgreSQL.
 *
 * Key constructs:
 * - A webhook with any right beyond `imbot` is refused before anything is stored: a wider key would let the agent
 *   read the owner's own chats, tasks and files (F1).
 * - The bot's token is committed before `Bot.register` is called. Bitrix returns the same bot for the same code
 *   and token, so a registration whose answer was lost is simply repeated; a token lost with it would leave the
 *   bot answering `BOT_OWNERSHIP_ERROR` forever.
 * - Calls to Bitrix happen between short transactions under the connector's lock on the family, never inside one:
 *   a slow portal does not hold a database connection, and a second delivery of the same message finds the first
 *   one's record and changes nothing.
 * - A working connection is never replaced by a webhook that is not proven: one the portal refused or did not
 *   check is dropped, and a new webhook of the same portal is stored only after the bot answered to it.
 * - Only Bitrix's answers (`AGENT_BITRIX24_*` from the client) become an outcome; anything else is a defect and
 *   propagates.
 */
import { withConnectorLock } from "../host/database.js";
import { AGENT_DISPLAY_NAME } from "../host/identity.js";
import { connectorLog } from "../host/log.js";
import { openConnectorSecret } from "../host/secrets.js";
import { AppError, isAppError } from "../host/tools.js";
import { type Bitrix24Client, type Bitrix24Webhook, bitrix24Client } from "./bitrix24-client.js";
import { botOf, webhookOf } from "./bitrix24-credentials.js";
import { webhookInvalid } from "./bitrix24-errors.js";
import { type Bitrix24Connection, bitrix24Repository } from "./bitrix24-repository.js";
import { BITRIX24_DECLARATION } from "./connector.js";

const CONNECTOR = BITRIX24_DECLARATION.name;
const BOT_SCOPE = "imbot";
// The portal may answer in a moment: the stored webhook waits for a retry instead of being sent again.
const TRANSIENT = new Set(["AGENT_BITRIX24_PORTAL_UNAVAILABLE", "AGENT_BITRIX24_RATE_LIMITED"]);
// The webhook itself is refused: retrying it cannot help, a new one is needed.
const WEBHOOK_REFUSED = new Set([
  "AGENT_BITRIX24_BOT_CODE_TAKEN",
  "AGENT_BITRIX24_REST_UNAVAILABLE",
  "AGENT_BITRIX24_WEBHOOK_INVALID",
  "AGENT_BITRIX24_WEBHOOK_SCOPE_TOO_WIDE",
]);

const log = connectorLog(CONNECTOR);

export type Bitrix24Outcome =
  | {
      readonly kind: "connected";
      /** Bitrix made a new bot: these chats need it added again. */
      readonly chatsToReAdd: readonly string[];
      readonly portal: string;
      readonly renewed: boolean;
      readonly replacedPortal: string | null;
    }
  /** The webhook is stored; the registration waits for the owner's retry. */
  | { readonly kind: "pending"; readonly error: AppError; readonly portal: string }
  /** Nothing of this webhook is kept; a stored one that Bitrix refused is marked `rejected`. */
  | { readonly kind: "refused"; readonly error: AppError }
  /** A new webhook was not taken; the working connection to `activePortal` is untouched. */
  | { readonly kind: "kept"; readonly activePortal: string; readonly error: AppError }
  /** A second delivery of the message already taken. */
  | { readonly kind: "repeat" };

/** What a registration can come to: a repeat and a kept connection are `accept`'s alone. */
type Registered = Exclude<Bitrix24Outcome, { kind: "kept" | "repeat" }>;

type Repository = Pick<
  typeof bitrix24Repository,
  "beginRegistration" | "completeRegistration" | "connection" | "markRejected" | "remove"
>;

interface Dependencies {
  client: Pick<Bitrix24Client, "registerBot" | "scopes" | "unregisterBot">;
  repository: Repository;
  locked: <T>(familyId: string, work: (tx: Parameters<Repository["remove"]>[0]) => Promise<T>) => Promise<T>;
}

interface AcceptInput {
  readonly createdBy: string;
  readonly familyId: string;
  readonly messageKey: string;
  readonly webhook: Bitrix24Webhook;
}

function stored(input: AcceptInput) {
  return {
    createdBy: input.createdBy,
    familyId: input.familyId,
    portalHost: input.webhook.host,
    webhookMessage: input.messageKey,
    webhookToken: input.webhook.token,
    webhookUserId: input.webhook.userId,
  };
}

function botStateUnknown(): AppError {
  return new AppError(
    "AGENT_BITRIX24_BOT_STATE_UNKNOWN",
    `Не удалось подтвердить, что бот «${AGENT_DISPLAY_NAME}» удалён в Битрикс24. Если он там есть, его можно удалить вручную.`,
    { isExpectedRefusal: true },
  );
}

function bitrixAnswer(error: unknown): error is AppError {
  return isAppError(error) && error.code.startsWith("AGENT_BITRIX24_");
}

export function createBitrix24Registration(dependencies: Dependencies) {
  const { client, locked, repository } = dependencies;

  async function checkScopes(webhook: Bitrix24Webhook): Promise<void> {
    const scopes = await client.scopes(webhook);
    if (!scopes.includes(BOT_SCOPE)) throw webhookInvalid({ missingScope: BOT_SCOPE });
    const extra = scopes.filter((scope) => scope !== BOT_SCOPE);
    if (extra.length > 0) {
      throw new AppError(
        "AGENT_BITRIX24_WEBHOOK_SCOPE_TOO_WIDE",
        "Этот вебхук даёт больше прав, чем нужно боту. Создайте отдельный входящий вебхук только с правом imbot и пришлите его.",
        { details: { extraScopes: extra.sort().join(",").slice(0, 200) }, isExpectedRefusal: true },
      );
    }
  }

  async function register(
    connection: Bitrix24Connection,
    webhook: Bitrix24Webhook,
    previous: { renewed: boolean; replacedPortal: string | null },
  ): Promise<Registered> {
    let botId: number;
    try {
      ({ botId } = await client.registerBot(webhook, {
        code: connection.botCode,
        name: AGENT_DISPLAY_NAME,
        token: openConnectorSecret(CONNECTOR, connection.botToken),
        type: connection.botType,
      }));
    } catch (error) {
      if (!bitrixAnswer(error)) throw error;
      if (!WEBHOOK_REFUSED.has(error.code)) return { error, kind: "pending", portal: connection.portalHost };
      await locked(connection.familyId, (tx) => repository.markRejected(tx, connection.id));
      return { error, kind: "refused" };
    }
    const { chatsToReAdd } = await locked(connection.familyId, (tx) => repository.completeRegistration(tx, { botId, connectionId: connection.id }));
    log.info("AGENT_BITRIX24_BOT_REGISTERED", { botChanged: chatsToReAdd.length > 0, renewed: previous.renewed });
    return { chatsToReAdd, kind: "connected", portal: connection.portalHost, ...previous };
  }

  /**
   * A new webhook of the portal that works now. The bot keeps its code and stored token, so Bitrix answers the new
   * webhook with the same bot or refuses it — `BOT_CODE_ALREADY_TAKEN` when it counts the webhook as another
   * application. Only an answer stores the webhook; until then the old one keeps working.
   */
  async function renew(working: Bitrix24Connection, input: AcceptInput): Promise<Bitrix24Outcome> {
    let botId: number;
    try {
      ({ botId } = await client.registerBot(input.webhook, {
        code: working.botCode,
        name: AGENT_DISPLAY_NAME,
        token: openConnectorSecret(CONNECTOR, working.botToken),
        type: working.botType,
      }));
    } catch (error) {
      if (!bitrixAnswer(error)) throw error;
      return { activePortal: working.portalHost, error, kind: "kept" };
    }
    const done = await locked(input.familyId, async (tx) => {
      const now = await repository.connection(input.familyId, tx);
      if (now?.webhookMessage === input.messageKey) return null;
      // Disconnected or replaced while Bitrix answered: the answer belongs to a connection that is gone.
      if (now?.id !== working.id || now.status !== "active") {
        throw new Error("AGENT_BITRIX24_RENEWAL_CONFLICT: the connection changed while its webhook was renewed");
      }
      const begun = await repository.beginRegistration(tx, stored(input));
      return await repository.completeRegistration(tx, { botId, connectionId: begun.connection.id });
    });
    if (done === null) return { kind: "repeat" };
    log.info("AGENT_BITRIX24_WEBHOOK_CAPTURED", { renewed: true, replaced: false });
    log.info("AGENT_BITRIX24_BOT_REGISTERED", { botChanged: done.chatsToReAdd.length > 0, renewed: true });
    return { chatsToReAdd: done.chatsToReAdd, kind: "connected", portal: working.portalHost, renewed: true, replacedPortal: null };
  }

  return {
    /**
     * A webhook the owner sent in the private message `messageKey` (`chat:message`). It never replaces a working
     * connection before it is proven: a refused or unchecked one is dropped, and a new webhook of the same portal
     * is stored only once the bot answers to it.
     */
    async accept(input: AcceptInput): Promise<Bitrix24Outcome> {
      const taken = async () => (await repository.connection(input.familyId))?.webhookMessage === input.messageKey;
      if (await taken()) return { kind: "repeat" };
      let checkFailed: AppError | null = null;
      try {
        await checkScopes(input.webhook);
      } catch (error) {
        if (!bitrixAnswer(error)) throw error;
        checkFailed = error;
      }
      const current = await repository.connection(input.familyId);
      const working = current?.status === "active" ? current : null;
      if (checkFailed !== null && working !== null) return { activePortal: working.portalHost, error: checkFailed, kind: "kept" };
      if (checkFailed !== null && !TRANSIENT.has(checkFailed.code)) return { error: checkFailed, kind: "refused" };
      if (checkFailed === null && working?.portalHost === input.webhook.host) return await renew(working, input);
      const begun = await locked(input.familyId, async (tx) => {
        // A second delivery that ran alongside this one stored the message first.
        if ((await repository.connection(input.familyId, tx))?.webhookMessage === input.messageKey) return null;
        return await repository.beginRegistration(tx, stored(input));
      });
      if (begun === null) return { kind: "repeat" };
      log.info("AGENT_BITRIX24_WEBHOOK_CAPTURED", { renewed: begun.renewed, replaced: begun.replacedPortal !== null });
      // Nothing works yet: the webhook is kept unchecked, and the retry checks its rights before registering.
      if (checkFailed !== null) return { error: checkFailed, kind: "pending", portal: input.webhook.host };
      return await register(begun.connection, input.webhook, { renewed: begun.renewed, replacedPortal: begun.replacedPortal });
    },

    /** The owner's "connect": finishes a registration the portal did not answer; null when nothing is stored. */
    async retry(familyId: string): Promise<Registered | { readonly kind: "active" | "webhook_needed"; readonly portal: string } | null> {
      const connection = await repository.connection(familyId);
      if (connection === null) return null;
      if (connection.status === "active") return { kind: "active", portal: connection.portalHost };
      if (connection.status === "rejected") return { kind: "webhook_needed", portal: connection.portalHost };
      const webhook = webhookOf(connection);
      try {
        await checkScopes(webhook);
      } catch (error) {
        if (!bitrixAnswer(error)) throw error;
        if (TRANSIENT.has(error.code)) return { error, kind: "pending", portal: connection.portalHost };
        await locked(familyId, (tx) => repository.markRejected(tx, connection.id));
        return { error, kind: "refused" };
      }
      return await register(connection, webhook, { renewed: true, replacedPortal: null });
    },

    /**
     * Removes the bot in Bitrix, then the connection with its chats and links. When Bitrix does not take the
     * removal, everything here is removed all the same and `botLeft` carries Bitrix's refusal; a bot whose
     * registration the portal never confirmed may exist there, and `botLeft` says it is unknown.
     */
    async disconnect(familyId: string): Promise<{ botLeft: AppError | null; portal: string } | null> {
      const connection = await repository.connection(familyId);
      if (connection === null) return null;
      let botLeft: AppError | null = null;
      if (connection.botId === null) {
        botLeft = botStateUnknown();
      } else {
        try {
          await client.unregisterBot(webhookOf(connection), botOf(connection));
        } catch (error) {
          if (!bitrixAnswer(error)) throw error;
          // Only a bot Bitrix no longer has needs no removal; one that answers to another key is still there.
          const gone = error.code === "AGENT_BITRIX24_BOT_MISSING" && error.details?.bitrixError === "BOT_NOT_FOUND";
          if (!gone) botLeft = error.code === "AGENT_BITRIX24_BOT_MISSING" ? botStateUnknown() : error;
        }
      }
      await locked(familyId, (tx) => repository.remove(tx, connection.id));
      log.info("AGENT_BITRIX24_DISCONNECTED", { botLeft: botLeft?.code ?? null });
      return { botLeft, portal: connection.portalHost };
    },
  };
}

export const bitrix24Registration = createBitrix24Registration({
  client: bitrix24Client,
  locked: (familyId, work) => withConnectorLock(CONNECTOR, familyId, work),
  repository: bitrix24Repository,
});
