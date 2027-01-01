/**
 * What the agent may ask a new person about, or tell them it can do (#660).
 *
 * Exports:
 * - `ACQUAINTANCE_TOPICS`, `AcquaintanceTopic`, `AcquaintanceTopicId`: the closed list, questions in their order.
 * - `AcquaintanceFacts`: what the database knows of this person's use of the agent.
 * - `availableTopics`: the topics still worth raising with them.
 * - `acquaintanceTopic`: one topic by its id, or null.
 *
 * Key constructs:
 * - A topic is raised once: an unanswered one is the person's no, as with an offered reminder (#636).
 * - A question stands here only when its answer changes what the agent does from the next message on; age, health,
 *   family, income and address are never asked.
 * - A capability counts as used by what the person has (a reminder, a scenario, a skill, a sent file), never by the
 *   agent's own calls: the agent sets up the list of open matters without being asked.
 * - `guide` is the model's: in English, with one example of the words people read.
 */
export type AcquaintanceTopicKind = "portrait" | "question" | "tip";

interface TopicDefinition {
  readonly guide: string;
  readonly id: string;
  readonly kind: AcquaintanceTopicKind;
  /** What to do with the person's answer; it stays in front of the model after the topic was raised. */
  readonly onAnswer: string;
  /** Whether the topic is pointless or impossible for this person. */
  readonly skip: (facts: AcquaintanceFacts) => boolean;
}

export interface AcquaintanceFacts {
  /** Tools the owner turned off for a guest. */
  readonly disabledTools: ReadonlySet<string>;
  readonly hasBackgroundTask: boolean;
  /** A reminder set or waiting for the person's timezone. */
  readonly hasReminder: boolean;
  readonly hasScenario: boolean;
  /** Personal memory records and lines of the chat notes together. */
  readonly knownFacts: number;
  readonly ownsSkill: boolean;
  readonly sentFile: boolean;
  readonly sentPhoto: boolean;
  readonly sentVoice: boolean;
  /** The zone is saved, or the reminder that waits for it asks by itself (#451). */
  readonly timezoneSettled: boolean;
  /** Days since the person first came. */
  readonly daysHere: number;
  readonly voiceRecognition: boolean;
}

export const PORTRAIT_AFTER_DAYS = 7;
export const PORTRAIT_MIN_FACTS = 3;

const without = (tool: string) => (facts: AcquaintanceFacts): boolean => facts.disabledTools.has(tool);
const NOTES = "keep it as a line of the chat notes with manage_behavior_preference and follow it from this very answer on";
const DO_IT = "they agreed: do what you offered, now";

export const ACQUAINTANCE_TOPICS = [
  {
    guide: "which city they are in, so that reminders come by their clock. «Кстати, в каком вы городе? Буду знать ваше время и смогу напоминать вовремя.» No buttons.",
    id: "city",
    kind: "question",
    onAnswer: "save the timezone of that city with notification_settings, action=set, source=person",
    skip: (facts) => facts.timezoneSettled || without("notification_settings")(facts),
  },
  {
    guide: "how to address them: «Как вам удобнее, на „ты“ или на „вы“?» with the buttons «На ты» and «На вы».",
    id: "address",
    kind: "question",
    onAnswer: NOTES,
    skip: without("manage_behavior_preference"),
  },
  {
    guide: "what they will need you for most: «Чтобы предлагать полезное, а не всё подряд: с чем чаще пригожусь?» with the buttons «💼 Работа», «🏠 Дом», «📚 Учёба», «🙂 Всё сразу».",
    id: "help",
    kind: "question",
    onAnswer: `${NOTES}, and choose later tips by it`,
    skip: without("manage_behavior_preference"),
  },
  {
    guide: "only right after a long answer of yours: whether that length suits them. «Так подробно хорошо или лучше короче?» with the buttons «👍 Так хорошо» and «✂️ Короче».",
    id: "length",
    kind: "question",
    onAnswer: NOTES,
    skip: without("manage_behavior_preference"),
  },
  {
    guide: "what repeats in their life and is easily forgotten: «Есть дело, которое повторяется каждую неделю и легко забывается? Возьму на себя.» No buttons.",
    id: "routine",
    kind: "question",
    onAnswer: "set the reminder or the scenario they describe; load the skill schedules first",
    skip: (facts) => facts.hasReminder || without("manage_reminder")(facts),
  },
  {
    guide: "you can remind them of something at a set time, once or regularly.",
    id: "reminders",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.hasReminder || without("manage_reminder")(facts),
  },
  {
    guide: "you can do the same work regularly by yourself and send the result, such as a morning digest or a weekly check of prices.",
    id: "scenario",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.hasScenario || without("manage_agent_schedule")(facts),
  },
  {
    guide: "they can send you a PDF, Word or Excel file, and you read it, answer by it or make a new one.",
    id: "files",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.sentFile,
  },
  {
    guide: "they can send you a photo of a receipt, a label, a page or a thing, and you read or explain it.",
    id: "photo",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.sentPhoto,
  },
  {
    guide: "they can talk to you by voice messages instead of typing.",
    id: "voice",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.sentVoice || !facts.voiceRecognition,
  },
  {
    guide: "you can take a long job, such as comparing many offers, into the background and come back with the result while they do other things.",
    id: "background",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.hasBackgroundTask || without("background_task")(facts),
  },
  {
    guide: "they can ask what you remember about them and have you correct or forget it.",
    id: "memory",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.knownFacts === 0 || without("manage_memory")(facts),
  },
  {
    guide: "after a task done the way they like: you can keep that way as a skill and repeat it on request.",
    id: "skill",
    kind: "tip",
    onAnswer: DO_IT,
    skip: (facts) => facts.ownsSkill || without("manage_skill")(facts),
  },
  {
    guide: "a service named in \"Where to go\" that they have not connected, such as mail or a calendar, when this task would have gone better with it.",
    id: "connection",
    kind: "tip",
    onAnswer: DO_IT,
    skip: () => false,
  },
  {
    guide: "once, what you have understood about them, so they can correct it: «Вот что я о вас поняла:», three to five short lines from the chat notes, their profile and the conversation, «Всё верно?», with the buttons «✅ Всё верно» and «✏️ Поправить». Leave out health, money, other people and anything marked sensitive; write nothing you are not sure of.",
    id: "portrait",
    kind: "portrait",
    onAnswer: "when something is wrong, ask what exactly and correct it where it is kept: the chat notes, manage_memory or notification_settings",
    skip: (facts) => facts.daysHere < PORTRAIT_AFTER_DAYS || facts.knownFacts < PORTRAIT_MIN_FACTS,
  },
] as const satisfies readonly TopicDefinition[];

export type AcquaintanceTopicId = (typeof ACQUAINTANCE_TOPICS)[number]["id"];
export type AcquaintanceTopic = TopicDefinition & { readonly id: AcquaintanceTopicId };

const TOPICS: readonly AcquaintanceTopic[] = ACQUAINTANCE_TOPICS;

export function acquaintanceTopic(id: string): AcquaintanceTopic | null {
  return TOPICS.find((topic) => topic.id === id) ?? null;
}

/** The topics never raised with this person that still make sense, in the order of the list. */
export function availableTopics(facts: AcquaintanceFacts, raised: ReadonlySet<string>): readonly AcquaintanceTopic[] {
  return TOPICS.filter((topic) => !raised.has(topic.id) && !topic.skip(facts));
}
