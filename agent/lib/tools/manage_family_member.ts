/**
 * The members of the family (#642).
 *
 * Export:
 * - `manage_family_member` (section `members` of `owner_settings`): shows who is in the family and removes a member.
 *
 * The removal names the person by `memberUserId` and `memberDisplayName` from the list, so the card shows a name and the
 * database rechecks it. It is not repeated by itself after a crash (the owner's door is not replay-safe): the list then
 * shows the removal as unfinished, and a repeat finishes the steps that are left.
 */
import { z } from "zod";

import { defineTool } from "../../runtime/tool.js";
import { isAppError } from "../app-error.js";
import { requireFamilyCaller, requirePrivateTelegramOwner } from "../family-context.js";
import { connectedServices } from "../members/access-closing.js";
import { removeFamilyMember } from "../members/member-removal.js";
import { memberRepository } from "../members/member-repository.js";
import { withCallExamples, type CallExamples } from "../tool-call-examples.js";
import { requireAction, requiredString, requiredUuid, requireInputRecord, requireOnlyFields } from "../tool-input-validation.js";

const INPUT_ERROR_CODE = "AGENT_FAMILY_MEMBER_INPUT_INVALID";
const TOOL_ACTIONS = ["list", "remove"] as const;
const TOP_LEVEL_FIELDS = ["action", "memberUserId", "memberDisplayName"] as const;

const manageFamilyMemberSchema = z.object({
  action: z.enum(TOOL_ACTIONS).describe("Required action: list or remove."),
  memberUserId: z.string().optional().describe("remove: the person's memberUserId from list."),
  memberDisplayName: z.string().optional().describe("remove: the person's displayName from list, copied exactly."),
}).strict();

function parseInput(raw: unknown) {
  const input = requireInputRecord(raw, "manage_family_member", INPUT_ERROR_CODE);
  requireOnlyFields(input, TOP_LEVEL_FIELDS, "manage_family_member", INPUT_ERROR_CODE);
  const action = requireAction(input, "manage_family_member", TOOL_ACTIONS, INPUT_ERROR_CODE);
  if (action === "list") return { action } as const;
  return {
    action,
    target: {
      memberDisplayName: requiredString(input, "memberDisplayName", INPUT_ERROR_CODE, "Анна", { maxLength: 200 }),
      memberUserId: requiredUuid(input, "memberUserId", INPUT_ERROR_CODE, "участник из manage_family_member с action=list"),
    },
  } as const;
}

const TOOL_DESCRIPTION = [
  "The members of the family: who has access as a family member, and removing one of them. Guests are a separate section.",
  "List: {\"action\":\"list\"} returns members (memberUserId, displayName, username, role, joinedAt, their connected services, shared and personal reminders and scenarios (personal ones only as a number), skills they wrote, external groups they are seen in) and formerMembers; cleanupFinished false there means some step after that removal did not finish: offer the owner to repeat remove for the same person, a repeat finishes the rest.",
  "Remove: {\"action\":\"remove\",\"memberUserId\":\"<from list>\",\"memberDisplayName\":\"<from list>\"} closes the person's access at once: running answers, background tasks and sandbox programs stop, their connected services are disconnected, their shared reminders pass to the owner as they are, their personal reminders and scenarios are paused, and the bot removes them from the family's Telegram group when it has that right.",
  "Their personal memory, files and history stay stored and closed, and nobody sees them, the owner included. An ordinary family invitation brings the person back with all of it; connected services are connected anew.",
  "Remove asks for confirmation with a card that names all of this; the list does not. The owner cannot be removed.",
  "In external groups the person stays and can still write to you there like anyone else.",
  "After a removal tell the owner every sentence of ownerMustDo: it is what only they can finish. When a removal came back with an unknown outcome, list first and look at cleanupFinished.",
].join(" ");

export const MANAGE_FAMILY_MEMBER_CALL_EXAMPLES: CallExamples = {
  list: { action: "list" },
  remove: { action: "remove", memberUserId: "<memberUserId из list>", memberDisplayName: "Анна" },
};

export default withCallExamples(defineTool({
  approval: async ({ session, toolInput }) => {
    let parsed: ReturnType<typeof parseInput>;
    try {
      parsed = parseInput(toolInput);
    } catch (error) {
      // An invalid call goes on to execution, whose own check refuses it with an example.
      if (isAppError(error)) return "not-applicable";
      throw error;
    }
    if (parsed.action === "list") return "not-applicable";
    // A person who cannot be removed gets no card: the model hears why and corrects the call or explains.
    const { familyId } = requireFamilyCaller({ session });
    const refusal = await memberRepository.removalRefusal({ familyId, ...parsed.target });
    return refusal === null ? "user-approval" : { reason: refusal.message, type: "denied" };
  },
  description: TOOL_DESCRIPTION,
  inputSchema: manageFamilyMemberSchema,
  async execute(input, ctx) {
    const parsed = parseInput(input);
    const owner = requirePrivateTelegramOwner(ctx);
    const scope = { familyId: owner.familyId, ownerUserId: owner.userId };
    if (parsed.action === "remove") return await removeFamilyMember({ ...scope, ...parsed.target });
    const listed = await memberRepository.list(scope);
    return {
      formerMembers: listed.formerMembers,
      members: await Promise.all(listed.members.map(async (member) => {
        const { externalGroups, familyReminders, familySkills, personalReminders, personalScenarios, sharedScenarios } = await memberRepository.holdings(owner.familyId, member.memberUserId);
        return {
          ...member, connectedServices: await connectedServices({ familyId: owner.familyId, userId: member.memberUserId }),
          externalGroups, familyReminders, familySkills, personalReminders, personalScenarios, sharedScenarios,
        };
      })),
    };
  },
}), MANAGE_FAMILY_MEMBER_CALL_EXAMPLES);
