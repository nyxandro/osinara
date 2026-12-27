/**
 * What a person asks to do with the topics of their private chat (#644).
 *
 * Exports:
 * - `PRIVATE_TOPICS_MAX`: how many topics one chat may have.
 * - `createPrivateTopicService`: the operations over Telegram and the database.
 * - `privateTopicService`: the production ones.
 *
 * Key constructs:
 * - Telegram's switch belongs to the whole bot: it is on while at least one chat needs it. Every change of a mark and of the
 *   switch runs under one lock, or two people changing theirs at once could leave it wrong.
 * - The mark is saved only after Telegram has agreed. When something fails after the switch, the switch is set by the saved
 *   marks again, or one person's failed request would leave topics on for everybody.
 * - A topic is deleted in Telegram first: it cannot be undone, and a repeat after a failure finds it gone and finishes here.
 *   A new one that could not be recorded is deleted again; only a lost answer of Telegram may leave an empty one behind.
 */
import type { PoolClient } from "pg";

import { AppError, isAppError } from "../app-error.js";
import { database } from "../database.js";
import { type PrivateTopic, type PrivateTopicChat, privateTopicRepository } from "./private-topic-repository.js";
import { type PlacedSchedule, privateTopicSchedules } from "./private-topic-schedules.js";
import { type PrivateTopicTelegram, privateTopicTelegram } from "./private-topic-telegram.js";

export const PRIVATE_TOPICS_MAX = 20;
const SWITCH_LOCK_KEY = "private-topics-switch";

async function underSwitchLock<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await database().connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [SWITCH_LOCK_KEY]);
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

export interface PrivateTopicsOverview {
  readonly enabled: boolean;
  readonly schedules: readonly PlacedSchedule[];
  readonly topics: readonly PrivateTopic[];
}

export function createPrivateTopicService(telegram: PrivateTopicTelegram) {
  /** Runs a change that may move the switch; after a failure the switch follows the saved marks again. */
  async function change<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    try {
      return await underSwitchLock(work);
    } catch (error) {
      if (!isAppError(error) || !error.isExpectedRefusal) await restoreSwitch();
      throw error;
    }
  }

  async function restoreSwitch(): Promise<void> {
    try {
      await underSwitchLock(async (client) => { await telegram.switchTopics(await privateTopicRepository.anyEnabled(client)); });
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_CHAT_TOPICS_SWITCH_UNKNOWN", error: error instanceof Error ? error.message : String(error) }));
    }
  }

  async function enable(client: PoolClient, chat: PrivateTopicChat): Promise<void> {
    if (!await privateTopicRepository.isEnabled(chat.telegramChatId, client)) {
      await privateTopicSchedules.requireNoneRunning(client, chat.telegramChatId, "topics");
      await privateTopicRepository.setEnabled(client, chat, true);
      await privateTopicSchedules.returnHome(client, chat.telegramChatId);
    }
    // Also when the mark is on already: the switch may have been turned off by hand in BotFather.
    await telegram.switchTopics(true);
  }

  async function deleteInTelegram(client: PoolClient, telegramChatId: string, messageThreadId: string): Promise<void> {
    // Telegram manages topics only while its switch is on: it may be off for everybody, or by hand in BotFather.
    await telegram.switchTopics(true);
    try {
      await telegram.deleteTopic(telegramChatId, messageThreadId);
    } finally {
      if (!await privateTopicRepository.anyEnabled(client)) await telegram.switchTopics(false);
    }
  }

  async function removeUnrecorded(telegramChatId: string, messageThreadId: string): Promise<void> {
    try {
      await underSwitchLock((client) => deleteInTelegram(client, telegramChatId, messageThreadId));
    } catch (error) {
      console.error(JSON.stringify({ code: "AGENT_CHAT_TOPIC_UNRECORDED", error: error instanceof Error ? error.message : String(error), messageThreadId }));
    }
  }

  function sameTitle(topics: readonly PrivateTopic[], title: string): PrivateTopic | undefined {
    return topics.find((topic) => topic.title.toLowerCase() === title.toLowerCase());
  }

  async function requireTopic(client: PoolClient, telegramChatId: string, topicId: string): Promise<PrivateTopic> {
    const found = (await privateTopicRepository.list(telegramChatId, client)).find((topic) => topic.id === topicId);
    if (found === undefined) throw new AppError("AGENT_CHAT_TOPIC_NOT_FOUND", "Такой темы в этом чате нет. Возьмите topicId из list", { isExpectedRefusal: true });
    return found;
  }

  return {
    async overview(telegramChatId: string): Promise<PrivateTopicsOverview> {
      return {
        enabled: await privateTopicRepository.isEnabled(telegramChatId),
        schedules: await privateTopicSchedules.list(database(), telegramChatId),
        topics: await privateTopicRepository.list(telegramChatId),
      };
    },

    async turnOn(chat: PrivateTopicChat): Promise<void> {
      await change((client) => enable(client, chat));
    },

    /** `tabsStay`: somebody else still uses topics, so Telegram goes on showing the tabs of this chat too. */
    async turnOff(chat: PrivateTopicChat): Promise<{ tabsStay: boolean }> {
      return await change(async (client) => {
        await privateTopicSchedules.requireNoneRunning(client, chat.telegramChatId, "topics");
        await privateTopicRepository.setEnabled(client, chat, false);
        await privateTopicSchedules.leaveTopics(client, chat.telegramChatId, { forget: false, messageThreadId: null });
        const needed = await privateTopicRepository.anyEnabled(client);
        if (!needed) await telegram.switchTopics(false);
        return { tabsStay: needed && (await privateTopicRepository.list(chat.telegramChatId, client)).length > 0 };
      });
    },

    /** A title is used once in a chat: the person tells topics apart by it, and so does the card of a deletion. */
    async create(chat: PrivateTopicChat, wanted: { brief: string | null; title: string }): Promise<{ created: boolean; topic: PrivateTopic }> {
      let madeThreadId: string | null = null;
      try {
        return await change(async (client) => {
          const topics = await privateTopicRepository.list(chat.telegramChatId, client);
          const same = sameTitle(topics, wanted.title);
          if (same === undefined && topics.length >= PRIVATE_TOPICS_MAX) {
            throw new AppError("AGENT_CHAT_TOPIC_LIMIT_REACHED", `В чате уже ${PRIVATE_TOPICS_MAX} тем. Предложите человеку удалить лишнюю`, { isExpectedRefusal: true });
          }
          await enable(client, chat);
          if (same !== undefined) return { created: false, topic: same };
          madeThreadId = await telegram.createTopic(chat.telegramChatId, wanted.title);
          return { created: true, topic: await privateTopicRepository.add(client, chat.telegramChatId, { ...wanted, messageThreadId: madeThreadId }) };
        });
      } catch (error) {
        if (madeThreadId !== null) await removeUnrecorded(chat.telegramChatId, madeThreadId);
        throw error;
      }
    },

    async rename(chat: PrivateTopicChat, topicId: string, title: string): Promise<PrivateTopic> {
      return await underSwitchLock(async (client) => {
        const topic = await requireTopic(client, chat.telegramChatId, topicId);
        const same = sameTitle(await privateTopicRepository.list(chat.telegramChatId, client), title);
        if (same !== undefined && same.id !== topic.id) {
          throw new AppError("AGENT_CHAT_TOPIC_TITLE_TAKEN", `Тема «${same.title}» в этом чате уже есть. Назовите эту иначе`, { isExpectedRefusal: true });
        }
        await telegram.renameTopic(chat.telegramChatId, topic.messageThreadId, title);
        await privateTopicRepository.rename(topic.id, title, client);
        return { ...topic, title };
      });
    },

    /** Separate scenarios write to a topic, or to the common chat when `topicId` is null. */
    async place(chat: PrivateTopicChat, scheduleIds: readonly string[], topicId: string | null): Promise<PlacedSchedule[]> {
      return await underSwitchLock(async (client) => {
        if (topicId !== null && !await privateTopicRepository.isEnabled(chat.telegramChatId, client)) {
          throw new AppError("AGENT_CHAT_TOPICS_OFF", "Темы в этом чате выключены. Если человек просит сценарий в теме, сначала включите их: action on", { isExpectedRefusal: true });
        }
        const topic = topicId === null ? null : await requireTopic(client, chat.telegramChatId, topicId);
        const known = await privateTopicSchedules.list(client, chat.telegramChatId);
        const chosen = scheduleIds.map((id) => known.find((schedule) => schedule.id === id));
        if (chosen.some((schedule) => schedule === undefined)) {
          throw new AppError("AGENT_SCHEDULE_NOT_FOUND", "Среди сценариев этого чата такого нет. Возьмите id из list", { isExpectedRefusal: true });
        }
        const wakeup = chosen.find((schedule) => schedule!.kind === "wakeup");
        if (wakeup !== undefined) {
          throw new AppError(
            "AGENT_CHAT_TOPIC_WAKEUP_STAYS",
            `«${wakeup.title}» — пробуждение, оно продолжает разговор, в котором поставлено, и в другую тему не переносится. Чтобы оно шло в теме, человек просит о нём прямо там`,
            { isExpectedRefusal: true },
          );
        }
        await privateTopicSchedules.requireNoneRunning(client, chat.telegramChatId, { scheduleIds });
        await privateTopicSchedules.placeScenarios(client, chat.telegramChatId, scheduleIds, topic);
        return (await privateTopicSchedules.list(client, chat.telegramChatId)).filter((schedule) => scheduleIds.includes(schedule.id));
      });
    },

    /** `title` is what the person confirmed: a topic renamed since then is another choice. */
    async delete(chat: PrivateTopicChat, topicId: string, title: string): Promise<{ title: string }> {
      return await change(async (client) => {
        const topic = await requireTopic(client, chat.telegramChatId, topicId);
        if (topic.title !== title) {
          throw new AppError("AGENT_CHAT_TOPIC_NOT_FOUND", `Тема теперь называется «${topic.title}», а подтверждали удаление «${title}». Ничего не удалено, спросите человека снова`, { isExpectedRefusal: true });
        }
        await privateTopicSchedules.requireNoneRunning(client, chat.telegramChatId, { messageThreadId: topic.messageThreadId });
        await deleteInTelegram(client, chat.telegramChatId, topic.messageThreadId);
        await privateTopicSchedules.leaveTopics(client, chat.telegramChatId, { forget: true, messageThreadId: topic.messageThreadId });
        await privateTopicRepository.markDeleted(client, topic.id);
        return { title: topic.title };
      });
    },
  };
}

export const privateTopicService = createPrivateTopicService(privateTopicTelegram);
