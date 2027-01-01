/**
 * The first message a person gets once they are let in (#660).
 *
 * Exports:
 * - `WelcomeAudience`: the owner of a new installation, a guest, a family member, or one of the last two let back in.
 * - `welcomeMessage`: its words and buttons.
 * - `createWelcome`, `WelcomeOutcome`: sends it once over given dependencies.
 * - `deliverWelcome`: the same over Telegram and PostgreSQL.
 *
 * Key constructs:
 * - The application writes it, not the model: it must come at once and say the same to everyone.
 * - Claimed before the send, so a repeated webhook or approval sends no second one, and a crash between the access and
 *   the claim is made up for when the same link is handled again.
 * - It goes out as a service notice with buttons, recorded in the chat's history: the agent knows what was said and
 *   understands a tap. Its buttons stay until they are tapped.
 * - Access never depends on it: a failed send is logged, and the person can simply write.
 */
import { AGENT_DISPLAY_NAME } from "../agent-name.js";
import type { FamilyRole } from "../family-access.js";
import { loadGuestAccessPolicy } from "../guests/guest-repository.js";
import { voiceTranscriptionModel } from "../model-registry.js";
import { connectorNotices } from "../proactive-deliveries/connector-notices.js";
import { acquaintanceRepository } from "./acquaintance-repository.js";

export type WelcomeAudience = NewAudience | "returned_guest" | "returned_member";
type NewAudience = "guest" | "member" | "owner";

/** `sent_before`: it reached the person earlier; `failed`: Telegram confirmed nothing, now or in an earlier attempt. */
export type WelcomeOutcome = "delivered" | "failed" | "sent_before";

const FIRST_LINE: Readonly<Record<NewAudience, string>> = {
  guest: `Привет! Я ${AGENT_DISPLAY_NAME}.`,
  member: `Привет! Я ${AGENT_DISPLAY_NAME}. Владелец открыл вам доступ.`,
  owner: `Привет! Я ${AGENT_DISPLAY_NAME}. Вы — владелец этого агента.`,
};

const MEMORY_LINE: Readonly<Record<NewAudience, string>> = {
  guest: "Ваша память отдельная и не пересекается с памятью других людей.",
  member: "Личное остаётся в этом чате, в семейную память я записываю только по вашей просьбе.",
  owner: "Близких и гостей приглашаете только вы, у каждого будет своя память.",
};

// A removed member's shared reminders went to the owner and go on (#642): only their own wait for them.
const RETURNED = {
  returned_guest:
    "С возвращением! Доступ к агенту снова открыт: ваша память и файлы на месте, а напоминания и сценарии стоят на паузе — попросите меня их возобновить. Сервисы, которые вы подключали, нужно подключить заново.",
  returned_member:
    "С возвращением! Доступ снова открыт: ваша память и файлы на месте. Личные напоминания и сценарии стоят на паузе — попросите меня их возобновить; общие напоминания остались у владельца. Сервисы, которые вы подключали, нужно подключить заново.",
} as const;

const FIRST_TASKS = ["⏰ Напомнить о деле", "📄 Разобрать файл", "🔎 Найти и сравнить", "✨ Что вы умеете?"] as const;
const INVITE_BUTTON = "👥 Добавить близких";

export function welcomeMessage(audience: WelcomeAudience, options: { readonly voice: boolean }): { readonly buttons: readonly string[]; readonly text: string } {
  if (audience === "returned_guest" || audience === "returned_member") return { buttons: [], text: RETURNED[audience] };
  const how = options.voice ? "Пишите или наговаривайте голосом обычными словами" : "Пишите обычными словами";
  return {
    buttons: audience === "owner" ? [...FIRST_TASKS, INVITE_BUTTON] : FIRST_TASKS,
    text: [
      `${FIRST_LINE[audience]} ${how}: найду, разберу файл или фото, напомню вовремя.`,
      MEMORY_LINE[audience],
      "С чего начнём?",
    ].join("\n\n"),
  };
}

export interface WelcomeRecipient {
  readonly familyId: string;
  readonly role: FamilyRole;
  readonly telegramUserId: string;
  readonly userId: string;
}

interface WelcomeDependencies {
  readonly deliver: typeof connectorNotices.deliver;
  readonly isGuest: (familyId: string) => Promise<boolean>;
  readonly repository: Pick<typeof acquaintanceRepository, "claimWelcome" | "hasReturned" | "welcomeConfirmed">;
  readonly voice: boolean;
}

export function createWelcome(dependencies: WelcomeDependencies) {
  async function audienceOf(recipient: WelcomeRecipient, returned: boolean): Promise<WelcomeAudience> {
    if (recipient.role === "owner") return "owner";
    // A guest is the only member of a family of their own (#471).
    const audience = await dependencies.isGuest(recipient.familyId) ? "guest" : "member";
    return returned ? `returned_${audience}` : audience;
  }

  return async function deliverWelcome(recipient: WelcomeRecipient, now = new Date()): Promise<WelcomeOutcome> {
    try {
      const returned = await dependencies.repository.hasReturned(recipient.userId);
      if (!await dependencies.repository.claimWelcome(recipient.userId, now, { returned })) {
        return await dependencies.repository.welcomeConfirmed(recipient.userId) ? "sent_before" : "failed";
      }
      const audience = await audienceOf(recipient, returned);
      const { buttons, text } = welcomeMessage(audience, { voice: dependencies.voice });
      const { delivered } = await dependencies.deliver({
        ...(buttons.length === 0 ? {} : { buttons, buttonsStay: true }),
        connector: "acquaintance",
        familyId: recipient.familyId,
        kind: "welcome",
        now,
        // A private chat with the bot has the id of its person.
        recipients: [{
          addresseeTelegramUserId: recipient.telegramUserId, chatId: recipient.telegramUserId, chatType: "private",
          groupId: null, ownerUserId: recipient.userId,
        }],
        scope: "personal",
        sourceId: recipient.userId,
        text,
        title: "Приветствие",
      });
      return delivered > 0 ? "delivered" : "failed";
    } catch (error) {
      console.error(JSON.stringify({
        code: "AGENT_ACQUAINTANCE_WELCOME_FAILED", error: error instanceof Error ? error.message : String(error),
      }));
      return "failed";
    }
  };
}

export const deliverWelcome = createWelcome({
  deliver: connectorNotices.deliver,
  isGuest: async (familyId) => await loadGuestAccessPolicy(familyId) !== null,
  repository: acquaintanceRepository,
  voice: voiceTranscriptionModel !== null,
});
