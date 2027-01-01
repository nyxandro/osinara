/**
 * Family invitation model-input contract tests.
 *
 * Constructs covered:
 * - Machine-visible required action enum in an object schema.
 * - Shared semantic validation before approval and execution.
 * - Explicit safe handling of MiniMax sibling-field materialization.
 * - Complete payload and bounded-correction guidance in the tool description.
 * - Durable fail-closed delivery when Telegram succeeds but completion persistence fails.
 * - The list of candidates waiting for confirmation is an action that asks no confirmation (#457).
 */
import type { ToolContext } from "../runtime/tool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const {
  approveInvitation,
  createInvitation,
  deliverFamilyInvitation,
  listPendingInvitations,
  markInvitationDelivered,
  markInvitationDeliveryStarted,
} = vi.hoisted(() => ({
  approveInvitation: vi.fn(),
  createInvitation: vi.fn(),
  deliverFamilyInvitation: vi.fn(),
  listPendingInvitations: vi.fn(),
  markInvitationDelivered: vi.fn(),
  markInvitationDeliveryStarted: vi.fn(),
}));

vi.mock("./family-context.js", () => ({
  requirePrivateTelegramOwner: vi.fn(() => ({
    familyId: "family-1",
    telegramChatId: "101",
    userId: "owner-1",
  })),
}));
vi.mock("./family-repository.js", () => ({
  familyRepository: {
    approveInvitation,
    createInvitation,
    listPendingInvitations,
    markInvitationDelivered,
    markInvitationDeliveryStarted,
  },
}));
vi.mock("./telegram-delivery.js", () => ({ deliverFamilyInvitation }));
const readmit = vi.hoisted(() => vi.fn());
vi.mock("./members/family-group-access.js", () => ({ familyGroupAccess: { readmit } }));
const deliverWelcome = vi.hoisted(() => vi.fn());
vi.mock("./acquaintance/welcome.js", () => ({ deliverWelcome }));
const findIdentity = vi.hoisted(() => vi.fn());
vi.mock("./telegram-repository.js", () => ({ telegramRepository: { findIdentity } }));

import manageFamilyInvitation, { MANAGE_FAMILY_INVITATION_CALL_EXAMPLES } from "./tools/manage_family_invitation.js";

const context = { callId: "call-1" } as ToolContext;

function approvalFor(input: Record<string, unknown>) {
  return (manageFamilyInvitation.approval as (context: never) => unknown)(
    { toolInput: input } as never,
  );
}

describe("manage_family_invitation model input", () => {
  beforeEach(() => {
    approveInvitation.mockReset();
    createInvitation.mockReset();
    listPendingInvitations.mockReset();
    deliverFamilyInvitation.mockReset();
    markInvitationDelivered.mockReset();
    markInvitationDeliveryStarted.mockReset();
    deliverWelcome.mockReset().mockResolvedValue("delivered");
    findIdentity.mockReset().mockResolvedValue({ familyId: "family-1", role: "member", userId: "user-2" });
    createInvitation.mockResolvedValue({
      deliveryRequired: false,
      expiresAt: new Date("2026-08-06T10:00:00.000Z"),
    });
  });

  it("publishes a required action enum in an object schema", () => {
    const schema = z.toJSONSchema(manageFamilyInvitation.inputSchema as z.ZodType) as {
      properties: Record<string, { enum?: string[] }>;
      required?: string[];
      type?: string;
    };

    expect(schema.type).toBe("object");
    expect(schema.required).toContain("action");
    expect(schema.properties.action?.enum).toEqual(["list", "create", "approve"]);
  });

  it("lists the candidates waiting for confirmation without asking for one and without a change", async () => {
    listPendingInvitations.mockResolvedValue({ candidates: [] });

    expect(approvalFor({ action: "list" })).toBe("not-applicable");
    await expect(manageFamilyInvitation.execute({ action: "list" } as never, context))
      .resolves.toEqual({ candidates: [] });
    expect(listPendingInvitations).toHaveBeenCalledWith("family-1", "owner-1");
    for (const method of [approveInvitation, createInvitation]) expect(method).not.toHaveBeenCalled();
    expect(approvalFor({ action: "create" })).toBe("user-approval");
  });

  it("refuses a list call that carries a candidate", async () => {
    await expect(manageFamilyInvitation.execute({ action: "list", invitationId: "x" } as never, context))
      .rejects.toMatchObject({ code: "AGENT_FAMILY_INVITATION_INPUT_INVALID" });
    expect(listPendingInvitations).not.toHaveBeenCalled();
  });

  it("passes an incomplete approval candidate to execution, which refuses it with an example", async () => {
    const invalid = { action: "approve" };

    // Thrown in the approval step, the refusal would end the turn instead of reaching the model.
    expect(approvalFor(invalid)).toBe("not-applicable");
    await expect(manageFamilyInvitation.execute(invalid as never, context)).rejects.toMatchObject({
      contract: {
        code: "AGENT_FAMILY_INVITATION_INPUT_INVALID",
        example: MANAGE_FAMILY_INVITATION_CALL_EXAMPLES.approve,
        reason: expect.stringContaining("candidateDisplayName"),
      },
    });
    expect(approveInvitation).not.toHaveBeenCalled();
  });

  it("lifts the ban of a returned member in the family's group, and says where it did not work (#642)", async () => {
    const candidate = { candidateDisplayName: "Анна", candidateTelegramUserId: "123456789", invitationId: "00000000-0000-4000-8000-000000000001" };
    approveInvitation.mockResolvedValue({ approved: true, returned: false });
    await expect(manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context)).resolves.toEqual({ approved: true, personNotified: true });
    expect(readmit).not.toHaveBeenCalled();

    approveInvitation.mockResolvedValue({ approved: true, returned: true });
    readmit.mockResolvedValueOnce([]).mockResolvedValueOnce(["Дом"]);
    const back = await manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context);
    expect(back).toMatchObject({ approved: true, returned: true });
    expect(back).not.toHaveProperty("ownerMustDo");
    expect(readmit).toHaveBeenCalledWith({ familyId: "family-1", telegramUserId: "123456789" });
    await expect(manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context))
      .resolves.toMatchObject({ ownerMustDo: [expect.stringContaining("«Дом» всё ещё не пускает")] });
  });

  it("does not send again when delivery completion fails and the runtime replays the call", async () => {
    const invitation = {
      code: "invite-code",
      deliveryRequired: true,
      expiresAt: "2026-08-06T10:00:00.000Z",
      invitationId: "00000000-0000-4000-8000-000000000001",
    };
    createInvitation
      .mockResolvedValueOnce(invitation)
      .mockRejectedValueOnce(new Error(
        "AGENT_INVITATION_DELIVERY_AMBIGUOUS: Не удалось подтвердить отправку приглашения",
      ));
    markInvitationDelivered.mockRejectedValueOnce(new Error(
      "AGENT_INVITATION_DELIVERY_AMBIGUOUS: Не удалось подтвердить отправку приглашения",
    ));

    await expect(manageFamilyInvitation.execute({ action: "create" }, context))
      .rejects.toThrowError(/AGENT_INVITATION_DELIVERY_AMBIGUOUS/u);
    await expect(manageFamilyInvitation.execute({ action: "create" }, context))
      .rejects.toThrowError(/AGENT_INVITATION_DELIVERY_AMBIGUOUS/u);

    expect(markInvitationDeliveryStarted).toHaveBeenCalledTimes(1);
    expect(deliverFamilyInvitation).toHaveBeenCalledTimes(1);
    expect(markInvitationDeliveryStarted.mock.invocationCallOrder[0])
      .toBeLessThan(deliverFamilyInvitation.mock.invocationCallOrder[0]!);
    expect(deliverFamilyInvitation.mock.invocationCallOrder[0])
      .toBeLessThan(markInvitationDelivered.mock.invocationCallOrder[0]!);
  });

  it("tells the approved person that the access is open, and the owner when that did not reach them (#660)", async () => {
    const candidate = { candidateDisplayName: "Анна", candidateTelegramUserId: "123456789", invitationId: "00000000-0000-4000-8000-000000000001" };
    approveInvitation.mockResolvedValue({ approved: true, returned: false });
    await manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context);
    expect(deliverWelcome).toHaveBeenCalledExactlyOnceWith({
      familyId: "family-1", role: "member", telegramUserId: "123456789", userId: "user-2",
    });

    deliverWelcome.mockResolvedValue("failed");
    await expect(manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context))
      .resolves.toMatchObject({ approved: true, personNotified: false, ownerMustTell: expect.stringContaining("Напишите ему сами") });

    // A broken lookup costs the message, never the approval or the returned member's way back into the group.
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    approveInvitation.mockResolvedValue({ approved: true, returned: true });
    findIdentity.mockRejectedValue(new Error("database down"));
    readmit.mockReset().mockResolvedValue([]);
    await expect(manageFamilyInvitation.execute({ action: "approve", ...candidate } as never, context))
      .resolves.toMatchObject({ approved: true, personNotified: false, returned: true });
    expect(readmit).toHaveBeenCalledOnce();
    logged.mockRestore();
  });

  it("ignores only known approve siblings when MiniMax materializes them for create", async () => {
    const input = {
      action: "create",
      candidateDisplayName: "Анна",
      candidateTelegramUserId: "123456789",
      invitationId: "00000000-0000-4000-8000-000000000001",
    } as const;

    expect(approvalFor(input)).toBe("user-approval");
    await expect(manageFamilyInvitation.execute(input, context)).resolves.toMatchObject({
      deliveredTo: expect.stringContaining("owner's private chat"),
    });
    expect(createInvitation).toHaveBeenCalledWith("family-1", "owner-1", "call-1", "member");
    expect(approveInvitation).not.toHaveBeenCalled();
  });

  it("refuses unpublished fields in execution, after an approval step that lets them through", async () => {
    const invalid = { action: "create", familyId: "family-2" };

    expect(approvalFor(invalid)).toBe("not-applicable");
    await expect(manageFamilyInvitation.execute(invalid as never, context)).rejects.toMatchObject({
      contract: { code: "AGENT_FAMILY_INVITATION_INPUT_INVALID", reason: expect.stringContaining("familyId") },
    });
    expect(createInvitation).not.toHaveBeenCalled();
  });

  it("documents every action payload without defaults", () => {
    const description = manageFamilyInvitation.description;

    for (const fragment of [
      '{"action":"list"}',
      '{"action":"create"}',
      '"action":"approve"',
      "invitationId",
      "candidateTelegramUserId",
      "candidateDisplayName",
      "never guess",
    ]) expect(description).toContain(fragment);
  });
});
