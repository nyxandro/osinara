/**
 * The confirmation card of a member's removal (#642).
 *
 * Exports:
 * - `MemberApprovalSubject`, `findMemberApprovalSubject`: the member as their record knows them and what the removal
 *   touches, or null for anyone who is not in the owner's family.
 * - `memberRemovalPrompt`: the card's text; refuses a call that names the person otherwise than their record does.
 *
 * Like a guest's card (#479), it is built from the record and not from the model's words, and a call that execution would
 * refuse gets no card.
 */
import { database } from "../database.js";
import { MEMBER_REMOVAL_CONSEQUENCE } from "../telegram-hitl/approval-consequences.js";
import { approvalFact, buildApprovalMessage } from "../telegram-hitl/approval-message.js";
import { connectedServices } from "./access-closing.js";
import { type MemberHoldings, memberNotFound, memberRepository } from "./member-repository.js";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface MemberApprovalSubject {
  readonly displayName: string;
  readonly holdings: MemberHoldings;
  readonly services: readonly string[];
  readonly telegramUserId: string;
  readonly username: string | null;
}

/** A person already removed is found too: repeating the removal finishes what failed the first time. */
export async function findMemberApprovalSubject(input: { readonly familyId: string; readonly memberUserId: string }): Promise<MemberApprovalSubject | null> {
  if (!UUID_PATTERN.test(input.memberUserId)) return null;
  const person = (await database().query<{ display_name: string; telegram_user_id: string; telegram_username: string | null }>(
    `SELECT display_name, telegram_user_id, telegram_username FROM users
      WHERE id = $1 AND (EXISTS (SELECT 1 FROM family_memberships WHERE family_id = $2 AND user_id = $1)
        OR EXISTS (SELECT 1 FROM former_family_members WHERE family_id = $2 AND user_id = $1))`,
    [input.memberUserId, input.familyId],
  )).rows[0];
  if (person === undefined) return null;
  const [holdings, services] = await Promise.all([
    memberRepository.holdings(input.familyId, input.memberUserId),
    connectedServices({ familyId: input.familyId, userId: input.memberUserId }),
  ]);
  return { displayName: person.display_name, holdings, services, telegramUserId: person.telegram_user_id, username: person.telegram_username };
}

function quoted(titles: readonly string[]): string {
  return titles.map((title) => `«${title}»`).join(", ");
}

/** A line only for what this person really has: an empty one would make the owner look for a loss that is not there. */
function listFact(label: string, items: readonly string[]): string[] {
  return items.length === 0 ? [] : approvalFact(label, items.join(", "));
}

function familyRemindersFact({ familyReminders, familyRemindersPaused }: MemberHoldings): string {
  return familyRemindersPaused === 0
    ? `Общие напоминания: ${familyReminders}, перейдут к вам и продолжат приходить`
    : `Общие напоминания: ${familyReminders}, перейдут к вам; из них на паузе: ${familyRemindersPaused}, они на ней и останутся`;
}

export function memberRemovalPrompt(member: MemberApprovalSubject | null, calledName: unknown): string {
  if (member === null || member.displayName !== calledName) throw memberNotFound();
  const { holdings } = member;
  return buildApprovalMessage({
    actionLabel: "убрать человека из семьи и закрыть ему доступ к агенту",
    consequence: MEMBER_REMOVAL_CONSEQUENCE,
    facts: [
      ...approvalFact("Кого", `${member.displayName} (${member.username ? `@${member.username}` : `Telegram ID ${member.telegramUserId}`})`),
      ...(holdings.familyReminders > 0 ? [familyRemindersFact(holdings)] : []),
      ...(holdings.personalReminders > 0 ? [`Личные напоминания: ${holdings.personalReminders}, встанут на паузу`] : []),
      ...listFact("Общие сценарии, встанут на паузу", holdings.sharedScenarios.map((title) => `«${title}»`)),
      ...(holdings.personalScenarios > 0 ? [`Личные сценарии: ${holdings.personalScenarios}, встанут на паузу`] : []),
      ...listFact("Будет отключено", member.services),
      ...(holdings.familyGroups.length > 0 ? approvalFact("Семейная группа", `${quoted(holdings.familyGroups)}, бот удалит человека оттуда, если у него есть такое право`) : []),
      ...(holdings.externalGroups.length > 0 ? approvalFact("Останется во внешних группах и сможет писать там агенту, как любой участник", quoted(holdings.externalGroups)) : []),
    ],
  });
}
