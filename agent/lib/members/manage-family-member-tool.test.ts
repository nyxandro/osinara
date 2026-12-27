/**
 * The owner's members tool (#642), section `members` of `owner_settings`.
 *
 * Constructs covered:
 * - The list asks no confirmation and says what each member holds; a removal asks for the button.
 * - An invalid removal reaches execution and is refused there, before anything changes; a person who cannot be removed
 *   gets no card, and the model hears why.
 * - The card is drawn from the person's record: what passes to the owner, what stops and what stays; a call that names
 *   them otherwise gets no card, through the owner's door too.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ToolContext } from "../../runtime/tool.js";

const repository = vi.hoisted(() => ({ holdings: vi.fn(), list: vi.fn(), remove: vi.fn(), removalRefusal: vi.fn() }));
const removeFamilyMember = vi.hoisted(() => vi.fn());

vi.mock("../family-context.js", () => ({
  requireFamilyCaller: vi.fn(() => ({ familyId: "family-1", role: "owner", userId: "owner-1" })),
  requirePrivateTelegramOwner: vi.fn(() => ({ familyId: "family-1", role: "owner", telegramChatId: "101", userId: "owner-1" })),
}));
vi.mock("./member-repository.js", async (original) => ({ ...await original<object>(), memberRepository: repository }));
vi.mock("./member-removal.js", () => ({ removeFamilyMember }));
vi.mock("./access-closing.js", () => ({ closePersonAccess: vi.fn(), connectedServices: vi.fn(async () => ["Почта"]) }));

import { createTelegramApprovalPresenter } from "../telegram-hitl/approval-presentation.js";
import { MEMBER_REMOVAL_CONSEQUENCE } from "../telegram-hitl/approval-consequences.js";
import manageFamilyMember from "../tools/manage_family_member.js";
import { type MemberApprovalSubject, memberRemovalPrompt } from "./member-removal-card.js";
import { memberNotFound } from "./member-repository.js";

const CONTEXT = { callId: "call-1" } as ToolContext;
const MASHA = { memberDisplayName: "Маша", memberUserId: "00000000-0000-4000-8000-000000000007" };
const EMPTY = { externalGroups: [], familyGroups: [], familyReminders: 0, familyRemindersPaused: 0, familySkills: [], personalReminders: 0, personalScenarios: 0, sharedScenarios: [] };

function subject(overrides: Partial<MemberApprovalSubject> = {}): MemberApprovalSubject {
  return { displayName: "Маша", holdings: EMPTY, services: [], telegramUserId: "777", username: "masha", ...overrides };
}

async function approvalFor(toolInput: Record<string, unknown>) {
  return await (manageFamilyMember.approval as (context: never) => unknown)({ session: {}, toolInput } as never);
}

describe("manage_family_member", () => {
  beforeEach(() => {
    for (const fn of [...Object.values(repository), removeFamilyMember]) fn.mockReset();
  });

  it("lists members with what they hold, without confirmation", async () => {
    repository.list.mockResolvedValue({ formerMembers: [], members: [{ displayName: "Маша", memberUserId: MASHA.memberUserId, role: "member" }] });
    repository.holdings.mockResolvedValue({ ...EMPTY, familyReminders: 2, sharedScenarios: ["Дайджест"] });

    expect(await approvalFor({ action: "list" })).toBe("not-applicable");
    await expect(manageFamilyMember.execute({ action: "list" } as never, CONTEXT)).resolves.toMatchObject({
      members: [{ connectedServices: ["Почта"], displayName: "Маша", familyReminders: 2, sharedScenarios: ["Дайджест"] }],
    });
  });

  it("removes only after the button, and refuses a call that names nobody", async () => {
    removeFamilyMember.mockResolvedValue({ removed: true });
    repository.removalRefusal.mockResolvedValue(null);

    expect(await approvalFor({ action: "remove", ...MASHA })).toBe("user-approval");
    await expect(manageFamilyMember.execute({ action: "remove", ...MASHA } as never, CONTEXT)).resolves.toEqual({ removed: true });
    expect(removeFamilyMember).toHaveBeenCalledWith({ familyId: "family-1", ownerUserId: "owner-1", ...MASHA });

    expect(await approvalFor({ action: "remove", memberDisplayName: "Маша" })).toBe("not-applicable");
    await expect(manageFamilyMember.execute({ action: "remove", memberDisplayName: "Маша" } as never, CONTEXT))
      .rejects.toMatchObject({ code: "AGENT_FAMILY_MEMBER_INPUT_INVALID" });
    expect(removeFamilyMember).toHaveBeenCalledOnce();
  });

  it("shows no card for a person who cannot be removed, and tells the model why", async () => {
    repository.removalRefusal.mockResolvedValue(memberNotFound());

    expect(await approvalFor({ action: "remove", ...MASHA })).toEqual({ reason: expect.stringContaining("AGENT_MEMBER_NOT_FOUND"), type: "denied" });
    expect(repository.removalRefusal).toHaveBeenCalledWith({ familyId: "family-1", ...MASHA });
  });

  it("shows on the card only what the person really has", () => {
    const full = memberRemovalPrompt(subject({
      holdings: { ...EMPTY, externalGroups: ["Работа"], familyGroups: ["Дом"], familyReminders: 2, personalReminders: 3, personalScenarios: 1, sharedScenarios: ["Дайджест"] },
      services: ["Почта"],
    }), "Маша");
    expect(full).toContain("Кого: Маша (@masha)");
    expect(full).toContain("Общие напоминания: 2, перейдут к вам");
    expect(full).toContain("Личные напоминания: 3, встанут на паузу");
    expect(full).toContain("Общие сценарии, встанут на паузу: «Дайджест»");
    expect(full).toContain("Личные сценарии: 1, встанут на паузу");
    expect(full).toContain("Будет отключено: Почта");
    expect(full).toContain("Семейная группа: «Дом», бот удалит человека оттуда");
    expect(full).toContain("Останется во внешних группах и сможет писать там агенту, как любой участник: «Работа»");
    const paused = memberRemovalPrompt(subject({ holdings: { ...EMPTY, familyReminders: 3, familyRemindersPaused: 2 } }), "Маша");
    expect(paused).toContain("Общие напоминания: 3, перейдут к вам; из них на паузе: 2");
    expect(paused).not.toContain("продолжат приходить");
    expect(full.endsWith(MEMBER_REMOVAL_CONSEQUENCE)).toBe(true);

    const bare = memberRemovalPrompt(subject({ username: null }), "Маша");
    expect(bare).toContain("Кого: Маша (Telegram ID 777)");
    expect(bare.split("\n\n")).toHaveLength(3);
    expect(() => memberRemovalPrompt(subject(), "Мария")).toThrow(/AGENT_MEMBER_NOT_FOUND/u);
    expect(() => memberRemovalPrompt(null, "Маша")).toThrow(/AGENT_MEMBER_NOT_FOUND/u);
  });

  it("draws the same card for a call through the owner's settings door", async () => {
    const unused = vi.fn();
    const findMember = vi.fn().mockResolvedValue(subject());
    const present = createTelegramApprovalPresenter({
      connectorCards: new Map(), findApiKey: unused, findExternalSchedule: unused, findGroupTitle: unused, findGuest: unused, findMember,
      findProfileProjectionGroup: unused,
    });
    const action = { callId: "door", input: { call: { action: "remove", ...MASHA }, section: "members" }, kind: "tool-call" as const, toolName: "owner_settings" };

    const card = await present({ action, kind: "tool-approval", options: [{ id: "approve", label: "Yes" }], prompt: "", requestId: "r" }, { session: {} } as never);

    expect(findMember).toHaveBeenCalledWith(MASHA.memberUserId, expect.anything());
    expect(card.prompt).toContain("Подтверждение: убрать человека из семьи");
    expect(card.action).toEqual(action);
  });
});
