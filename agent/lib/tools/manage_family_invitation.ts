/**
 * Consolidated family invitation mutation tool.
 *
 * Export:
 * - `manage_family_invitation`: lists the candidates waiting for confirmation, creates a one-time
 *   invitation or approves a candidate.
 *
 * Key constructs:
 * - Object-shaped model schema publishes a required finite action discriminator.
 * - One semantic parser validates both approval and execution inputs; the list asks no confirmation.
 * - Input validators prevent malformed payloads from reaching invitation side effects.
 */
import { defineTool } from "../../runtime/tool.js";
import { z } from "zod";

import { deliverWelcome } from "../acquaintance/welcome.js";
import { isAppError } from "../app-error.js";
import { requirePrivateTelegramOwner } from "../family-context.js";
import { familyRepository } from "../family-repository.js";
import { familyGroupAccess } from "../members/family-group-access.js";
import { deliverFamilyInvitation } from "../telegram-delivery.js";
import { telegramRepository } from "../telegram-repository.js";
import { withCallExamples, type CallExamples } from "../tool-call-examples.js";
import {
  requireAction,
  requiredString,
  requiredUuid,
  requireInputRecord,
  requireOnlyFields,
} from "../tool-input-validation.js";

const INPUT_ERROR_CODE = "AGENT_FAMILY_INVITATION_INPUT_INVALID";
const TOOL_ACTIONS = ["list", "create", "approve"] as const;
const TOP_LEVEL_FIELDS = [
  "action",
  "candidateDisplayName",
  "candidateTelegramUserId",
  "invitationId",
] as const;

const manageFamilyInvitationSchema = z.object({
  action: z.enum(TOOL_ACTIONS).describe("Required action: list, create or approve."),
  candidateDisplayName: z.string().optional().describe("Required only for action=approve."),
  candidateTelegramUserId: z.string().optional().describe("Required only for action=approve."),
  invitationId: z.string().optional().describe("A UUID, required only for action=approve."),
}).strict();

function requireApproveInput(input: Record<string, unknown>) {
  requireOnlyFields(input, [
    "action",
    "candidateDisplayName",
    "candidateTelegramUserId",
    "invitationId",
  ], "action=approve", INPUT_ERROR_CODE);
  return {
    candidateDisplayName: requiredString(input, "candidateDisplayName", INPUT_ERROR_CODE, "Анна", {
      maxLength: 200,
    }),
    candidateTelegramUserId: requiredString(input, "candidateTelegramUserId", INPUT_ERROR_CODE, "123456789", {
      maxLength: 64,
    }),
    invitationId: requiredUuid(input, "invitationId", INPUT_ERROR_CODE, "приглашение из manage_family_invitation с action=list"),
  };
}

/** Whether the approved person was told that the access is open (#660). The approval stands whatever happens here. */
async function welcomeApproved(familyId: string, telegramUserId: string): Promise<boolean> {
  try {
    const identity = await telegramRepository.findIdentity(telegramUserId);
    if (identity === null || identity.familyId !== familyId) return false;
    return await deliverWelcome({ familyId, role: identity.role, telegramUserId, userId: identity.userId }) !== "failed";
  } catch (error) {
    console.error(JSON.stringify({ code: "AGENT_ACQUAINTANCE_WELCOME_FAILED", error: error instanceof Error ? error.message : String(error) }));
    return false;
  }
}

const NOT_TOLD = {
  ownerMustTell: "Доступ открыт, но подтверждения, что сообщение дошло до человека, нет. Напишите ему сами, что агентом уже можно пользоваться.",
  personNotified: false,
} as const;

function requireManageFamilyInvitationInput(input: unknown) {
  const payload = requireInputRecord(input, "manage_family_invitation", INPUT_ERROR_CODE);
  requireOnlyFields(payload, TOP_LEVEL_FIELDS, "manage_family_invitation", INPUT_ERROR_CODE);
  const action = requireAction(payload, "manage_family_invitation", TOOL_ACTIONS, INPUT_ERROR_CODE);

  if (action === "list") {
    requireOnlyFields(payload, ["action"], "action=list", INPUT_ERROR_CODE);
    return { action } as const;
  }
  // MiniMax may materialize known approve-only siblings for create. Creation ignores them and
  // cannot bind a candidate accidentally; unpublished fields still fail in the global guard.
  if (action === "create") return { action } as const;
  return { action, candidate: requireApproveInput(payload) } as const;
}

const TOOL_DESCRIPTION = [
  "Show the family candidates waiting for confirmation, create a one-time family invitation or approve a candidate from that list; only the owner can use it. Create and approve ask for confirmation, the list does not.",
  "List: {\"action\":\"list\"}.",
  "Create: {\"action\":\"create\"} with no candidate fields.",
  "Approve: {\"action\":\"approve\",\"invitationId\":\"<UUID from the list>\",\"candidateTelegramUserId\":\"123456789\",\"candidateDisplayName\":\"Анна\"}, all three copied exactly from the chosen candidate; never guess them. A candidate with wasMember was removed by the owner before: approving brings back their memory, files and history, so say so. When an approve came back with an unknown outcome, repeat it with the same three values: it finishes what is left.",
].join(" ");

export const MANAGE_FAMILY_INVITATION_CALL_EXAMPLES: CallExamples = {
  list: { action: "list" },
  create: { action: "create" },
  approve: { action: "approve", invitationId: "<UUID из списка action=list>", candidateTelegramUserId: "123456789", candidateDisplayName: "Анна" },
};

export default withCallExamples(defineTool({
  // Repeating it after a crash is safe: its effect is keyed on the call id.
  replaySafe: true,
  approval: ({ toolInput }) => {
    try {
      // Reading the list changes nothing, so the owner is not asked to confirm it.
      return requireManageFamilyInvitationInput(toolInput).action === "list" ? "not-applicable" : "user-approval";
    } catch (error) {
      // An invalid call goes on to execution, whose own check refuses it before any change and
      // answers with an example; thrown here, it would end the turn.
      if (isAppError(error)) return "not-applicable";
      throw error;
    }
  },
  description: TOOL_DESCRIPTION,
  inputSchema: manageFamilyInvitationSchema,
  async execute(input, ctx) {
    const parsed = requireManageFamilyInvitationInput(input);
    const owner = requirePrivateTelegramOwner(ctx);
    if (parsed.action === "list") return await familyRepository.listPendingInvitations(owner.familyId, owner.userId);
    if (parsed.action === "approve") {
      const approved = await familyRepository.approveInvitation({
        approvedBy: owner.userId,
        familyId: owner.familyId,
        operationKey: ctx.callId,
        ...parsed.candidate,
      });
      const notified = await welcomeApproved(owner.familyId, parsed.candidate.candidateTelegramUserId) ? { personNotified: true } : NOT_TOLD;
      if (!approved.returned) return { approved: true, ...notified };
      // The removal banned them in the family's group: the owner's new decision lifts that too (#642).
      const stillClosed = await familyGroupAccess.readmit({ familyId: owner.familyId, telegramUserId: parsed.candidate.candidateTelegramUserId });
      return {
        approved: true,
        ...notified,
        returned: true,
        nextStep: "The person is back with their memory and files. Tell the owner: if they are not in the family's Telegram group, add them there again; their personal reminders and scenarios, and those shared scenarios of theirs that nobody has resumed, stay paused until resumed; their shared reminders, and the shared scenarios the owner has resumed meanwhile, are the owner's now and stay so; the services they had connected have to be connected anew.",
        ...(stillClosed.length === 0 ? {} : {
          ownerMustDo: stillClosed.map((title) => `Группа «${title}» всё ещё не пускает этого человека: уберите его из списка удалённых участников в настройках группы, потом добавьте в неё.`),
        }),
      };
    }

    const invitation = await familyRepository.createInvitation(
      owner.familyId,
      owner.userId,
      ctx.callId,
      "member",
    );
    if (invitation.deliveryRequired) {
      // The repository persists one transport attempt and rechecks live owner access before send.
      await familyRepository.markInvitationDeliveryStarted({
        createdBy: owner.userId,
        familyId: owner.familyId,
        invitationId: invitation.invitationId,
        operationKey: ctx.callId,
      });
      await deliverFamilyInvitation({
        audience: "family",
        chatId: owner.telegramChatId,
        code: invitation.code,
        expiresAt: invitation.expiresAt,
        signal: ctx.abortSignal,
      });
      await familyRepository.markInvitationDelivered({
        createdBy: owner.userId,
        familyId: owner.familyId,
        invitationId: invitation.invitationId,
        operationKey: ctx.callId,
      });
    }
    // Said in words: the model took "delivered" for a link already with the invited person.
    return { deliveredTo: "the owner's private chat; the owner forwards the link to the person", expiresAt: invitation.expiresAt };
  },
}), MANAGE_FAMILY_INVITATION_CALL_EXAMPLES);
