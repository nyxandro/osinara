/**
 * The verified caller a connector learns about (#596).
 *
 * Exports:
 * - `ConnectorCaller`, `ConnectorRole`: who asks, where, and whether a person is there.
 * - `connectorCaller`: projects the running turn's verified auth into a `ConnectorCaller`.
 * - `callerFromAuth`: the same for verified auth and a presence decided elsewhere, such as before a step.
 * - `privateChatCaller`: the sender of a private message before any turn exists, as their turn would see them.
 *
 * Everything comes from auth the application built from verified Telegram updates and database records;
 * nothing comes from the model. For anyone but the owner the projection reads one live record — whether the
 * session's family is a guest's — so an owner's change of guests works from the next call. A connector re-checks what it acts on
 * (membership, workspace, group) live through the window, as the core's own tools do.
 *
 * An external group's participants act as the group: their account, if they have one, is not the group's
 * business, so `userId` is absent there and `author` keeps only the Telegram identity.
 */
import type { SessionAuth, SessionAuthContext, SessionContext } from "../runtime/context.js";

import { CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE, conversationWakeupRunId } from "./conversation-wakeups/conversation-wakeup-turn.js";
import { type ConversationEnvironment, resolveConversationEnvironment } from "./conversation-environment.js";
import { evaluateConversationAccess, type FamilyIdentity } from "./family-access.js";
import { isFamilyOwner } from "./family-context.js";
import { guestPolicyFor } from "./guests/guest-policy.js";
import { resolveTelegramSessionActor } from "./telegram-session-actor.js";
import { type TurnPresence, turnPresence } from "./turn-presence.js";

export type ConnectorRole = "group" | "guest" | "member" | "owner";

export interface ConnectorCaller {
  readonly zone: ConversationEnvironment;
  readonly role: ConnectorRole;
  readonly familyId: string;
  /** The person's account; absent in an external group. */
  readonly userId?: string;
  readonly groupId?: string;
  readonly presence: TurnPresence;
  /**
   * The schedule behind a scenario turn: a run by schedule (`schedule`) or a wake-up in a conversation (`wakeup`),
   * which carries no title. A background task's result turn has none, though nobody is there either.
   */
  readonly scenario?: {
    readonly kind: "schedule" | "wakeup";
    readonly runId: string;
    readonly scheduleId: string;
    readonly title: string | null;
  };
  /** The person who wrote; absent for a channel or a bot writing in a group. */
  readonly author?: { readonly isFamilyOwner: boolean; readonly telegramUserId: string; readonly userId?: string };
}

function text(attributes: SessionAuthContext["attributes"] | undefined, name: string): string | null {
  const value = attributes?.[name];
  return typeof value === "string" && value ? value : null;
}

function scenarioOf(auth: SessionAuth): ConnectorCaller["scenario"] {
  // An isolated run's marks survive in the initiator when a button inside it continues under the presser's auth.
  for (const context of [auth.current, auth.initiator]) {
    const runId = text(context?.attributes, "scheduledRunId");
    const scheduleId = text(context?.attributes, "scheduleId");
    if (runId !== null && scheduleId !== null) {
      return { kind: "schedule", runId, scheduleId, title: text(context?.attributes, "scheduleTitle") };
    }
  }
  const wakeupRunId = conversationWakeupRunId(auth);
  const wakeupScheduleId = text(auth.current?.attributes, CONVERSATION_WAKEUP_SCHEDULE_ATTRIBUTE);
  return wakeupRunId !== null && wakeupScheduleId !== null
    ? { kind: "wakeup", runId: wakeupRunId, scheduleId: wakeupScheduleId, title: null }
    : undefined;
}

async function roleOf(auth: SessionAuth, zone: ConversationEnvironment): Promise<ConnectorRole> {
  if (zone === "external") return "group";
  // A guest is a member of their own family of one, never its owner: as in the core's tool surface, the owner's
  // turn reads no guest policy, and only another person's chat is looked up.
  if (isFamilyOwner(auth)) return "owner";
  return await guestPolicyFor(auth) !== null ? "guest" : "member";
}

export async function callerFromAuth(auth: SessionAuth, presence: TurnPresence): Promise<ConnectorCaller> {
  const zone = resolveConversationEnvironment(auth);
  const current = auth.current!;
  const familyId = text(current.attributes, "familyId")!;
  const groupId = text(current.attributes, "groupId");
  const userId = zone !== "external" && current.principalType === "user" ? current.principalId : null;
  const actor = resolveTelegramSessionActor(auth);
  const scenario = scenarioOf(auth);
  return {
    ...(actor?.kind === "telegram_user"
      ? { author: { isFamilyOwner: isFamilyOwner(auth), telegramUserId: actor.id, ...(userId === null ? {} : { userId }) } }
      : {}),
    familyId,
    ...(groupId === null ? {} : { groupId }),
    presence,
    role: await roleOf(auth, zone),
    ...(scenario === undefined ? {} : { scenario }),
    ...(userId === null ? {} : { userId }),
    zone,
  };
}

export async function connectorCaller(
  ctx: { readonly session: Pick<SessionContext["session"], "auth" | "parent" | "turn"> },
): Promise<ConnectorCaller> {
  return await callerFromAuth(ctx.session.auth, turnPresence(ctx.session));
}

/** Projects the account found by the sender's verified Telegram id through the same rules a private turn's auth gets. */
export async function privateChatCaller(identity: FamilyIdentity, telegramUserId: string): Promise<ConnectorCaller> {
  const decision = evaluateConversationAccess({
    actorKind: "telegram_user",
    chat: { id: telegramUserId, type: "private" },
    identity,
    registeredGroup: null,
  });
  if (!decision.allowed) throw decision.error;
  const auth: SessionAuth = {
    current: {
      attributes: {
        familyId: decision.access.familyId,
        memoryScopes: decision.access.memoryScopes,
        role: decision.access.role,
        telegramActorId: telegramUserId,
        telegramActorKind: "telegram_user",
        telegramChatId: telegramUserId,
        telegramChatType: "private",
        telegramUserId,
      },
      authenticator: "telegram",
      principalId: identity.userId,
      principalType: "user",
    },
    initiator: null,
  };
  return await callerFromAuth(auth, "live");
}
