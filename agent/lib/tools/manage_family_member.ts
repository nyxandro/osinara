/**
 * The members of the family (#642).
 *
 * Export:
 * - `manage_family_member` (section `members` of `owner_settings`): shows who is in the family and removes a member.
 *
 * The removal names the person by `memberUserId` and `memberDisplayName` from the list, so the card shows a name and the
 * database rechecks it. It can be repeated: a repeat finishes the steps that failed.
 */
import { z } from "zod";

import { defineTool } from "../../runtime/tool.js";
import { isAppError } from "../app-error.js";
import { requirePrivateTelegramOwner } from "../family-context.js";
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
  "List: {\"action\":\"list\"} returns members (memberUserId, displayName, username, role, joinedAt, their connected services, shared and personal reminders and scenarios (personal ones only as a number), skills they wrote, external groups they are seen in) and formerMembers.",
  "Remove: {\"action\":\"remove\",\"memberUserId\":\"<from list>\",\"memberDisplayName\":\"<from list>\"} closes the person's access at once: running answers, background tasks and sandbox programs stop, their connected services are disconnected, their shared reminders pass to the owner and go on, their personal reminders and scenarios are paused, and the bot removes them from the family's Telegram group when it has that right.",
  "Their personal memory, files and history stay stored and closed, and nobody sees them, the owner included. An ordinary family invitation brings the person back with all of it; connected services are connected anew.",
  "Remove asks for confirmation with a card that names all of this; the list does not. The owner cannot be removed.",
  "After a removal tell the owner every sentence of ownerMustDo: it is what only they can finish.",
].join(" ");

export const MANAGE_FAMILY_MEMBER_CALL_EXAMPLES: CallExamples = {
  list: { action: "list" },
  remove: { action: "remove", memberUserId: "<memberUserId из list>", memberDisplayName: "Анна" },
};

export default withCallExamples(defineTool({
  // A removal under way when the process stopped goes on: every part of it finds what is left to do.
  replaySafe: true,
  approval: ({ toolInput }) => {
    try {
      return parseInput(toolInput).action === "list" ? "not-applicable" : "user-approval";
    } catch (error) {
      // An invalid call goes on to execution, whose own check refuses it with an example.
      if (isAppError(error)) return "not-applicable";
      throw error;
    }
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
