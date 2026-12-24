/**
 * The removal of a family member, end to end (#642).
 *
 * Exports:
 * - `MemberRemovalDependencies`, `createMemberRemoval`: over injected parts; for tests.
 * - `removeFamilyMember`: the production removal.
 *
 * The database closes the access in one step; everything after it only cleans up and may fail part by part without giving
 * the access back. What a person has to finish by hand comes back as ready Russian sentences in `ownerMustDo`.
 */
import { type AccessClosing, closePersonAccess, type ClosedPerson, connectedServices } from "./access-closing.js";
import { type FamilyGroupAccess, familyGroupAccess, type GroupRemoval, type GroupRemovalOutcome } from "./family-group-access.js";
import { memberRepository, type MemberTarget } from "./member-repository.js";

export interface MemberRemovalDependencies {
  closeAccess(person: ClosedPerson): Promise<AccessClosing>;
  connectedServices(person: Pick<ClosedPerson, "familyId" | "userId">): Promise<string[]>;
  groups: Pick<FamilyGroupAccess, "remove">;
  repository: Pick<typeof memberRepository, "remove">;
}

const BY_HAND: Readonly<Partial<Record<GroupRemovalOutcome, (title: string) => string>>> = {
  administrator: (title) => `Удалите человека из группы «${title}» сами: там он администратор, а бот не может удалять администраторов.`,
  failed: (title) => `Проверьте группу «${title}»: удалить оттуда человека не получилось, Telegram не выполнил запрос. Если человек ещё там, удалите его сами.`,
  no_rights: (title) => `Если человек состоит в группе «${title}», удалите его оттуда сами: у бота там нет права удалять участников.`,
};

function byHand(groups: readonly GroupRemoval[], closing: AccessClosing): string[] {
  return [
    ...groups.flatMap(({ outcome, title }) => BY_HAND[outcome]?.(title) ?? []),
    ...closing.leftovers,
    ...(closing.unfinished.length === 0 ? [] : [`Доступ закрыт, но не удалось: ${closing.unfinished.join(", ")}. Попросите меня повторить удаление этого человека — повтор это доделает.`]),
  ];
}

export function createMemberRemoval(dependencies: MemberRemovalDependencies) {
  return async function removeMember(target: MemberTarget) {
    // Read before the removal: afterwards the services are gone.
    const services = await dependencies.connectedServices({ familyId: target.familyId, userId: target.memberUserId });
    const removal = await dependencies.repository.remove(target);
    const person = { familyId: target.familyId, telegramUserId: removal.telegramUserId, userId: target.memberUserId };
    const [closing, groups] = await Promise.all([dependencies.closeAccess(person), dependencies.groups.remove(person)]);
    const { holdings } = removal;
    return {
      displayName: target.memberDisplayName,
      removed: true as const,
      ...(removal.alreadyRemoved ? { alreadyRemoved: true as const } : {}),
      disconnectedServices: services,
      familyGroups: groups,
      familyRemindersNowYours: removal.familyRemindersHandedOver,
      ownerMustDo: byHand(groups, closing),
      pausedPersonalReminders: holdings.personalReminders,
      pausedPersonalScenarios: holdings.personalScenarios,
      pausedSharedScenarios: holdings.sharedScenarios,
      skillsKeptInLibrary: holdings.familySkills,
      stillInExternalGroups: holdings.externalGroups,
    };
  };
}

export const removeFamilyMember = createMemberRemoval({
  closeAccess: closePersonAccess,
  connectedServices,
  groups: familyGroupAccess,
  repository: memberRepository,
});
