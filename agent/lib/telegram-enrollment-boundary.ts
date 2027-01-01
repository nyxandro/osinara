/**
 * Telegram owner bootstrap and invitation deep-link boundary.
 *
 * Exports:
 * - `handleTelegramEnrollmentBoundary`: consumes enrollment-only private messages before the agent.
 *
 * Key constructs:
 * - Bootstrap claims accept only the exact one-time `/start <43-character-code>` command.
 * - Invitation claims and existing-member deep links never become ordinary model turns.
 * - A person whose access the owner closed reads that, not the invitation offered to a stranger (#642).
 * - A guest link admits its claimant at once (#471): the guest is welcomed and the inviting owner told.
 * - Whoever is let in gets one welcome with first tasks to tap (#660, `acquaintance/welcome.ts`). When a crash came between
 *   the access and the welcome, the same command handled again makes up for it; otherwise it changes nothing.
 * - A returning guest's API keys go back to the sandbox proxy (#474). The return is already committed: a failed
 *   publication is logged, and the next one (any key change, a repeated grant, a restart) puts them back.
 */
import type { TelegramContext } from "../runtime/telegram/channel-types.js";
import type { TelegramMessage } from "../runtime/telegram/inbound.js";

import type { GuestInvitationClaim } from "./guests/guest-enrollment.js";

import { telegramProfileName } from "./telegram-on-message-context.js";
import type { TelegramMessageRepositories } from "./telegram-on-message-repositories.js";

const OWNER_BOOTSTRAP_COMMAND_PATTERN = /^\/start ([A-Za-z0-9_-]{43})$/u;

const GUEST_RETURNED =
  "С возвращением! Доступ к агенту снова открыт: ваша память и файлы на месте, а напоминания и сценарии стоят на паузе — попросите меня их возобновить. Сервисы, которые вы подключали, нужно подключить заново.";

/**
 * One line to the owner about each guest who came in by their link, so a forwarded link that reached the wrong
 * person is noticed. The join is already committed: a failed notice is logged, and the owner still sees the
 * guest in their list.
 */
async function tellOwnerAboutGuest(ctx: TelegramContext, claim: GuestInvitationClaim, message: TelegramMessage): Promise<void> {
  const username = message.from?.username;
  const who = `${telegramProfileName(message)}${username ? ` (@${username})` : ""}`;
  const failed = (error: string) => console.error(JSON.stringify({ code: "AGENT_GUEST_JOIN_OWNER_NOTICE_FAILED", error }));
  try {
    const response = await ctx.telegram.request("sendMessage", {
      chat_id: claim.hostOwnerTelegramUserId,
      text: `Гость подключился по вашей ссылке: ${who}. Посмотреть гостей, выключить им инструменты и скиллы или закрыть доступ можно здесь, в личном чате со мной.`,
    });
    // Telegram answers a refusal (the owner blocked the bot, say) with ok=false rather than a thrown error.
    if (!response.ok) failed(`Telegram refused the notice with status ${response.status}`);
  } catch (error) {
    failed(error instanceof Error ? error.message : String(error));
  }
}

async function restoreReturningGuestKeys(apiKeys: TelegramMessageRepositories["apiKeys"]): Promise<void> {
  try {
    await apiKeys.publish();
  } catch (error) {
    console.error(JSON.stringify({
      code: "AGENT_API_KEY_PUBLISH_FAILED",
      error: error instanceof Error ? error.message : String(error),
      reason: "guest_returned",
    }));
  }
}

type EnrollmentRepositories = Pick<TelegramMessageRepositories, "acquaintance" | "apiKeys" | "family" | "formerPeople" | "telegram">;

async function admittedIdentity(repositories: EnrollmentRepositories, message: TelegramMessage) {
  const telegramUserId = message.from?.id;
  const identity = telegramUserId === undefined ? null : await repositories.telegram.findIdentity(telegramUserId);
  if (telegramUserId === undefined || identity === null) {
    throw new Error("AGENT_TELEGRAM_ENROLLMENT_IDENTITY_MISSING: после подключения не нашлась учётная запись человека");
  }
  return { ...identity, telegramUserId };
}

async function welcomeAdmitted(repositories: EnrollmentRepositories, message: TelegramMessage) {
  const { familyId, role, telegramUserId, userId } = await admittedIdentity(repositories, message);
  return await repositories.acquaintance.welcome({ familyId, role, telegramUserId, userId });
}

/** They have known the agent before: no questions of a new acquaintance. A failure costs at most one of those. */
async function markReturned(repositories: EnrollmentRepositories, message: TelegramMessage): Promise<void> {
  try {
    await repositories.acquaintance.endAsReturned((await admittedIdentity(repositories, message)).userId, new Date());
  } catch (error) {
    console.error(JSON.stringify({ code: "AGENT_ACQUAINTANCE_END_FAILED", error: error instanceof Error ? error.message : String(error) }));
  }
}

type TelegramIdentity = Awaited<ReturnType<TelegramMessageRepositories["telegram"]["findIdentity"]>>;

export async function handleTelegramEnrollmentBoundary(input: {
  ctx: TelegramContext;
  identity: TelegramIdentity;
  invitationCode: string | null;
  message: TelegramMessage;
  repositories: EnrollmentRepositories;
}): Promise<boolean> {
  // A replay after owner creation must never forward the one-time bootstrap secret to the model.
  if (input.identity && OWNER_BOOTSTRAP_COMMAND_PATTERN.test(input.message.text.trim())) {
    await welcomeAdmitted(input.repositories, input.message);
    return true;
  }
  // Invitation secrets are channel commands, not conversation content, even for existing members.
  if (input.identity && input.invitationCode) {
    if (await welcomeAdmitted(input.repositories, input.message) === "delivered") return true;
    await input.ctx.telegram.sendMessage(
      "AGENT_INVITATION_NOT_APPLICABLE: Вы уже подключены к агенту.",
    );
    return true;
  }
  if (input.identity || input.message.chat.type !== "private") return false;

  const sender = input.message.from;
  if (!sender) {
    throw new Error(
      "AGENT_TELEGRAM_ENROLLMENT_SENDER_MISSING: Telegram не передал отправителя команды подключения",
    );
  }
  const ownerConfigured = await input.repositories.telegram.hasOwner();

  // Bootstrap plaintext is consumed entirely at the channel boundary and never reaches the agent.
  if (!ownerConfigured) {
    const code = input.message.text.trim().match(OWNER_BOOTSTRAP_COMMAND_PATTERN)?.[1];
    if (!code) {
      await input.ctx.telegram.sendMessage(
        "AGENT_BOOTSTRAP_COMMAND_INVALID: Откройте одноразовую ссылку владельца, полученную на сервере.",
      );
      return true;
    }
    const claim = await input.repositories.telegram.claimFirstOwner(code, {
      displayName: telegramProfileName(input.message),
      telegramUserId: sender.id,
      ...(sender.username ? { username: sender.username } : {}),
    });
    if (claim === "claimed") {
      await welcomeAdmitted(input.repositories, input.message);
      return true;
    }
    await input.ctx.telegram.sendMessage(
      "AGENT_BOOTSTRAP_CODE_INVALID: Код недействителен или истек. Создайте новый код на сервере.",
    );
    return true;
  }

  // Only a strict Telegram deep-link command can enter the invitation verifier.
  if (input.invitationCode) {
    const claim = await input.repositories.family.claimInvitation(input.invitationCode, {
      displayName: telegramProfileName(input.message),
      telegramUserId: sender.id,
      ...(sender.username ? { username: sender.username } : {}),
    });
    if (claim === "pending") {
      await input.ctx.telegram.sendMessage(
        "AGENT_INVITATION_PENDING: Заявка отправлена владельцу. Доступ появится после подтверждения.",
      );
      return true;
    }
    if (claim === "former_guest") {
      await input.ctx.telegram.sendMessage(
        "AGENT_INVITATION_FORMER_GUEST: Вы были гостем этого агента, а гостя пока нельзя перевести в семью. Сообщите об этом владельцу.",
      );
      return true;
    }
    if (claim === "former_member") {
      await input.ctx.telegram.sendMessage(
        "AGENT_INVITATION_FORMER_MEMBER: Вы были участником семьи, поэтому гостем подключиться нельзя. Попросите владельца прислать приглашение в семью.",
      );
      return true;
    }
    if (claim !== "invalid") {
      // At once: after a crash the same link must not greet them as someone new.
      if (claim.guest === "returned") await markReturned(input.repositories, input.message);
      // The owner's line goes out before the welcome, whatever happens to it: it is how a wrong claimant is noticed.
      await tellOwnerAboutGuest(input.ctx, claim, input.message);
      // The removal took the guest's grants out of the proxy file; a new guest has none to put back.
      if (claim.guest === "returned") {
        await restoreReturningGuestKeys(input.repositories.apiKeys);
        await input.ctx.telegram.sendMessage(GUEST_RETURNED);
        return true;
      }
      await welcomeAdmitted(input.repositories, input.message);
      return true;
    }
  }

  await input.ctx.telegram.sendMessage(await input.repositories.formerPeople.accessWasClosed(sender.id)
    ? "AGENT_ACCESS_CLOSED: Владелец закрыл вам доступ. Вернуть его может только он — новым приглашением."
    : "AGENT_ACCESS_DENIED: У вас нет доступа. Попросите владельца отправить приглашение.");
  return true;
}
