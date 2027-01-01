/**
 * Telegram enrollment boundary tests.
 *
 * Constructs covered:
 * - `handleTelegramEnrollmentBoundary`: accepts exact bootstrap commands without model dispatch.
 * - Ordinary private text cannot consume a bootstrap attempt.
 * - Existing identities cannot turn invitation deep links into conversation content.
 * - A removed person reads that their access was closed; a guest link does not take a former member (#642).
 * - Whoever is let in gets one welcome (#660); a link handled again after a crash sends the one that was lost.
 * - A returning guest's API keys go back to the sandbox proxy (#474); a failed publication is logged and the
 *   guest is still let in.
 */
import { describe, expect, it, vi } from "vitest";

import { handleTelegramEnrollmentBoundary } from "./telegram-enrollment-boundary.js";
import {
  privateMessage,
  repositories,
  telegramContext,
} from "./telegram-on-message.test-fixtures.js";

describe("handleTelegramEnrollmentBoundary", () => {
  it("claims an owner only from the exact bootstrap command", async () => {
    const repository = repositories();
    const code = "a".repeat(43);
    repository.telegram.hasOwner.mockResolvedValue(false);
    repository.telegram.claimFirstOwner.mockResolvedValue("claimed");
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "family-1", role: "owner", userId: "user-1" });
    const { context, sendMessage } = telegramContext();

    const consumed = await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: null,
      message: privateMessage(`/start ${code}`),
      repositories: repository,
    });

    expect(consumed).toBe(true);
    expect(repository.telegram.claimFirstOwner).toHaveBeenCalledWith(code, {
      displayName: "Анна",
      telegramUserId: "telegram-101",
      username: "anna",
    });
    expect(repository.acquaintance.welcome).toHaveBeenCalledExactlyOnceWith({
      familyId: "family-1", role: "owner", telegramUserId: "telegram-101", userId: "user-1",
    });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does not spend bootstrap attempts on ordinary private text", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(false);
    const { context, sendMessage } = telegramContext();

    const consumed = await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: null,
      message: privateMessage("привет"),
      repositories: repository,
    });

    expect(consumed).toBe(true);
    expect(repository.telegram.claimFirstOwner).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      "AGENT_BOOTSTRAP_COMMAND_INVALID: Откройте одноразовую ссылку владельца, полученную на сервере.",
    );
  });

  it.each([
    [true, "AGENT_ACCESS_CLOSED: Владелец закрыл вам доступ. Вернуть его может только он — новым приглашением."],
    [false, "AGENT_ACCESS_DENIED: У вас нет доступа. Попросите владельца отправить приглашение."],
  ])("tells a removed person from a stranger (%s)", async (closed, text) => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.formerPeople.accessWasClosed.mockResolvedValue(closed);
    const { context, sendMessage } = telegramContext();

    await expect(handleTelegramEnrollmentBoundary({
      ctx: context, identity: null, invitationCode: null, message: privateMessage("привет"), repositories: repository,
    })).resolves.toBe(true);

    expect(repository.formerPeople.accessWasClosed).toHaveBeenCalledWith("telegram-101");
    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(text);
  });

  it("sends a former member who opened a guest link back to the owner", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.family.claimInvitation.mockResolvedValue("former_member");
    const { context, sendMessage } = telegramContext();

    await expect(handleTelegramEnrollmentBoundary({
      ctx: context, identity: null, invitationCode: "g".repeat(32), message: privateMessage(`/start ${"g".repeat(32)}`), repositories: repository,
    })).resolves.toBe(true);

    expect(sendMessage).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("AGENT_INVITATION_FORMER_MEMBER"));
  });

  it("welcomes a guest who opened a guest link and tells the inviting owner", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.family.claimInvitation.mockResolvedValue({ guest: "joined", hostOwnerTelegramUserId: "owner-77" });
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "guest-family", role: "member", userId: "guest-1" });
    const { context, sendMessage } = telegramContext();
    const request = vi.fn().mockResolvedValue({ ok: true });
    Object.assign(context.telegram, { request });

    const consumed = await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: "g".repeat(32),
      message: privateMessage(`/start ${"g".repeat(32)}`),
      repositories: repository,
    });

    expect(consumed).toBe(true);
    expect(repository.acquaintance.welcome).toHaveBeenCalledExactlyOnceWith({
      familyId: "guest-family", role: "member", telegramUserId: "telegram-101", userId: "guest-1",
    });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledWith("sendMessage", {
      chat_id: "owner-77",
      text: "Гость подключился по вашей ссылке: Анна (@anna). Посмотреть гостей, выключить им инструменты и скиллы или закрыть доступ можно здесь, в личном чате со мной.",
    });
    // A new guest holds no grants yet: nothing to put back.
    expect(repository.apiKeys.publish).not.toHaveBeenCalled();
  });

  it("welcomes a removed guest back and keeps the join when Telegram refuses the owner's notice", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.family.claimInvitation.mockResolvedValue({ guest: "returned", hostOwnerTelegramUserId: "owner-77" });
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "guest-family", role: "member", userId: "guest-1" });
    const { context, sendMessage } = telegramContext();
    Object.assign(context.telegram, { request: vi.fn().mockResolvedValue({ body: {}, ok: false, status: 403 }) });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const consumed = await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: "g".repeat(32),
      message: privateMessage(`/start ${"g".repeat(32)}`),
      repositories: repository,
    });

    expect(consumed).toBe(true);
    expect(sendMessage).toHaveBeenCalledWith(
      "С возвращением! Доступ к агенту снова открыт: ваша память и файлы на месте, а напоминания и сценарии стоят на паузе — попросите меня их возобновить. Сервисы, которые вы подключали, нужно подключить заново.",
    );
    expect(logged.mock.calls.some(([line]) => String(line).includes("AGENT_GUEST_JOIN_OWNER_NOTICE_FAILED"))).toBe(true);
    expect(repository.apiKeys.publish).toHaveBeenCalledOnce();
    // They have known the agent before: no welcome with first tasks and no questions.
    expect(repository.acquaintance.endAsReturned).toHaveBeenCalledWith("guest-1", expect.any(Date));
    expect(repository.acquaintance.welcome).not.toHaveBeenCalled();
    logged.mockRestore();
  });

  it("lets a returning guest in when their API keys could not be put back, and logs it", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.family.claimInvitation.mockResolvedValue({ guest: "returned", hostOwnerTelegramUserId: "owner-77" });
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "guest-family", role: "member", userId: "guest-1" });
    repository.apiKeys.publish.mockRejectedValue(new Error("disk full"));
    const { context, sendMessage } = telegramContext();
    Object.assign(context.telegram, { request: vi.fn().mockResolvedValue({ ok: true }) });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    await expect(handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: "g".repeat(32),
      message: privateMessage(`/start ${"g".repeat(32)}`),
      repositories: repository,
    })).resolves.toBe(true);

    expect(sendMessage).toHaveBeenCalledWith(expect.stringContaining("С возвращением!"));
    expect(logged.mock.calls.some(([line]) => String(line).includes("AGENT_API_KEY_PUBLISH_FAILED"))).toBe(true);
    logged.mockRestore();
  });

  it("tells a former guest plainly that a guest cannot join the family yet", async () => {
    const repository = repositories();
    repository.telegram.hasOwner.mockResolvedValue(true);
    repository.family.claimInvitation.mockResolvedValue("former_guest");
    const { context, sendMessage } = telegramContext();

    await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: null,
      invitationCode: "f".repeat(32),
      message: privateMessage(`/start ${"f".repeat(32)}`),
      repositories: repository,
    });

    expect(sendMessage).toHaveBeenCalledWith(
      "AGENT_INVITATION_FORMER_GUEST: Вы были гостем этого агента, а гостя пока нельзя перевести в семью. Сообщите об этом владельцу.",
    );
  });

  it("sends the welcome a crash had swallowed when the same link is handled again", async () => {
    const repository = repositories();
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "guest-family", role: "member", userId: "guest-1" });
    const { context, sendMessage } = telegramContext();

    await expect(handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: { familyId: "guest-family", role: "member", userId: "guest-1" },
      invitationCode: "g".repeat(32),
      message: privateMessage(`/start ${"g".repeat(32)}`),
      repositories: repository,
    })).resolves.toBe(true);

    expect(repository.acquaintance.welcome).toHaveBeenCalledOnce();
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("consumes an existing member invitation without claiming it", async () => {
    const repository = repositories();
    repository.acquaintance.welcome.mockResolvedValue("sent_before");
    repository.telegram.findIdentity.mockResolvedValue({ familyId: "family-1", role: "member", userId: "user-1" });
    const { context, sendMessage } = telegramContext();

    const consumed = await handleTelegramEnrollmentBoundary({
      ctx: context,
      identity: { familyId: "family-1", role: "member", userId: "user-1" },
      invitationCode: "a".repeat(32),
      message: privateMessage(`/start ${"a".repeat(32)}`),
      repositories: repository,
    });

    expect(consumed).toBe(true);
    expect(repository.family.claimInvitation).not.toHaveBeenCalled();
    expect(sendMessage).toHaveBeenCalledWith(
      "AGENT_INVITATION_NOT_APPLICABLE: Вы уже подключены к агенту.",
    );
  });
});
